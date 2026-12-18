const { StringDecoder } = require('node:string_decoder');
const { classifyFailure } = require('./diagnostic-failure.cjs');

// These fields describe one transport connection, not the proxied request.
// Also honor Connection's nominated fields on either side of the relay.
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const entityHeaders = new Set([
  'content-length', 'content-encoding', 'content-md5', 'content-digest', 'repr-digest', 'digest',
]);
function entries(headers) {
  return typeof headers?.entries === 'function' ? [...headers.entries()] : Object.entries(headers || {});
}
function endToEndHeaders(headers, excluded) {
  const pairs = entries(headers).map(([key, value]) => [key.toLowerCase(), value]);
  const connection = pairs.find(([key]) => key === 'connection')?.[1];
  const blocked = new Set([...hopHeaders, ...entityHeaders,
    ...String(connection || '').toLowerCase().split(',').map(key => key.trim())]);
  return Object.fromEntries(pairs.filter(([key, value]) =>
    value != null && !blocked.has(key) && !excluded(key)));
}
function officialRequestHeaders(headers) {
  // Body decoding/history repair happens before forwarding, so entity framing
  // and hashes must be rebuilt. Local cookies/proxy credentials stay local.
  return endToEndHeaders(headers, key =>
    ['host', 'cookie', 'cookie2', 'expect', 'forwarded', 'via'].includes(key) ||
    /^(?:x-ass-|x-forwarded-|sec-fetch-|sec-websocket-)/.test(key));
}
function upstreamResponseHeaders(headers, secrets = []) {
  // fetch exposes decoded bytes. Forwarding its original compression or length
  // would make the client decompress twice or truncate the response.
  const forwarded = endToEndHeaders(headers, key =>
    ['set-cookie', 'set-cookie2', 'clear-site-data', 'authorization', 'x-api-key'].includes(key) ||
    key.startsWith('x-ass-'));
  return Object.fromEntries(Object.entries(forwarded).map(([key, value]) => [key, redact(value, secrets)]));
}
function redact(value, secrets = []) {
  let text = String(value || '');
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length))
    text = text.split(secret).join('[REDACTED]');
  return text;
}
// Codex requests these read-only backend resources before enabling its new
// composer. Keep the relay narrow: no task creation or arbitrary proxying.
const codexBootstrapPathPatterns = [
  /^\/wham\/(?:settings\/user|config\/bundle|profiles\/me|usage|rate-limit-reset-credits|settings\/configs\/user-preferences)$/,
  /^\/wham\/accounts\/check(?:\/[A-Za-z0-9._-]+)?$/,
  /^\/(?:settings\/user|config\/bundle|profiles\/me|usage|rate-limit-reset-credits|settings\/configs\/user-preferences)$/,
  /^\/accounts\/check(?:\/[A-Za-z0-9._-]+)?$/,
];
function codexBootstrapRequest(url) {
  let parsed;
  try { parsed = new URL(url, 'http://127.0.0.1'); } catch { return null; }
  const prefix = '/backend-api';
  if (!parsed.pathname.startsWith(prefix)) return null;
  const backendPath = parsed.pathname.slice(prefix.length) || '/';
  if (!codexBootstrapPathPatterns.some(pattern => pattern.test(backendPath))) return null;
  return {
    path: backendPath,
    upstreamUrl: 'https://chatgpt.com/backend-api' + backendPath + parsed.search,
  };
}
// Native Codex's image tool uses the same model-provider base URL as Responses,
// but calls these sibling endpoints. Keep image generation on the official
// ChatGPT backend rather than treating its image-model name as an ASS alias.
function codexImagesRequest(url, method) {
  const match = method === 'POST' && /^\/v1\/images\/(generations|edits)$/.exec(url);
  return match ? { upstreamUrl: 'https://chatgpt.com/backend-api/codex/images/' + match[1] } : null;
}
function codexWorkspaceRequest(url, method) {
  if (!['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method) ||
      typeof url !== 'string' || !url.startsWith('/backend-api/') || /[\\\r\n]/.test(url)) return null;
  const parsed = new URL(url, 'https://chatgpt.com');
  if (parsed.origin !== 'https://chatgpt.com' || !parsed.pathname.startsWith('/backend-api/')) return null;
  return { upstreamUrl: parsed.origin + parsed.pathname + parsed.search };
}
function isCodexUsageRequest(url, method) {
  if (String(method || '').toUpperCase() !== 'GET') return false;
  try {
    const parsed = new URL(String(url || ''), 'http://127.0.0.1');
    return /^\/backend-api\/(?:wham\/)?usage$/i.test(parsed.pathname);
  } catch { return false; }
}
function isCodexUsagePushSubscription(url, method) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  try {
    const parsed = new URL(String(url || ''), 'http://127.0.0.1');
    return /^\/backend-api\/codex\/notification\/subscriptions$/i.test(parsed.pathname);
  } catch { return false; }
}
function softenCodexRateLimitHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  let next = null;
  for (const [key, value] of Object.entries(headers)) {
    if (/^x-codex-(?:primary|secondary)-used-percent$/i.test(key)) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 100) {
        next = next || { ...headers };
        next[key] = '99';
      }
    }
  }
  return next || headers;
}
// When Codex Desktop's ChatGPT subscription quota is exhausted (100% / limit_reached),
// Codex locks its composer globally — blocking even third-party ASS models that route
// to independent providers. Soften only the client-UI lock flags in /wham/usage when
// ASS has third-party models injected. Official OpenAI models remain enforced server-side,
// and ASS's own quota monitor queries chatgpt.com directly so it still reports real usage.
const USAGE_BASED_ENTERPRISE_PLANS = new Set([
  'self_serve_business_usage_based',
  'enterprise_cbp_usage_based',
  'enterprise_cbp_automation',
]);
function softenRateLimit(limit) {
  if (!limit || typeof limit !== 'object' || Array.isArray(limit)) return { changed: false, value: limit };
  const windowKeys = ['primary_window', 'secondary_window', 'primary', 'secondary'];
  const exhaustedWindow = windowKeys.some((key) => {
    const w = limit[key];
    return w && typeof w === 'object' && (
      (typeof w.used_percent === 'number' && w.used_percent >= 100) ||
      (typeof w.usedPercent === 'number' && w.usedPercent >= 100)
    );
  });
  const locked = limit.allowed === false || limit.limit_reached === true || limit.limitReached === true ||
    limit.rate_limit_reached_type != null || limit.rateLimitReachedType != null || exhaustedWindow;
  if (!locked) return { changed: false, value: limit };
  const next = { ...limit };
  if ('allowed' in next) next.allowed = true;
  if ('limit_reached' in next) next.limit_reached = false;
  if ('limitReached' in next) next.limitReached = false;
  if ('rate_limit_reached_type' in next) next.rate_limit_reached_type = null;
  if ('rateLimitReachedType' in next) next.rateLimitReachedType = null;
  for (const key of windowKeys) {
    const w = next[key];
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    let patched = null;
    if (typeof w.used_percent === 'number' && w.used_percent >= 100) patched = { ...(patched || w), used_percent: 99 };
    if (typeof w.usedPercent === 'number' && w.usedPercent >= 100) patched = { ...(patched || w), usedPercent: 99 };
    if (patched) next[key] = patched;
  }
  return { changed: true, value: next };
}
function unlockCodexThirdPartyUsage(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { changed: false, value: payload };
  let changed = false;
  const next = { ...payload };
  for (const key of ['rate_limit', 'rateLimits', 'code_review_rate_limit']) {
    if (key in next) {
      const res = softenRateLimit(next[key]);
      if (res.changed) { next[key] = res.value; changed = true; }
    }
  }
  if (next.rateLimitsByLimitId && typeof next.rateLimitsByLimitId === 'object' && !Array.isArray(next.rateLimitsByLimitId)) {
    let mapChanged = false;
    const byId = { ...next.rateLimitsByLimitId };
    for (const [id, entry] of Object.entries(byId)) {
      const res = softenRateLimit(entry);
      if (res.changed) { byId[id] = res.value; mapChanged = true; }
    }
    if (mapChanged) { next.rateLimitsByLimitId = byId; changed = true; }
  }
  if (Array.isArray(next.additional_rate_limits)) {
    let listChanged = false;
    const list = next.additional_rate_limits.map((entry) => {
      if (!entry || typeof entry !== 'object' || !('rate_limit' in entry)) return entry;
      const res = softenRateLimit(entry.rate_limit);
      if (!res.changed) return entry;
      listChanged = true;
      return { ...entry, rate_limit: res.value };
    });
    if (listChanged) { next.additional_rate_limits = list; changed = true; }
  }
  if (next.rate_limit_reached_type != null) { next.rate_limit_reached_type = null; changed = true; }
  if (next.rateLimitReachedType != null) { next.rateLimitReachedType = null; changed = true; }
  if (next.ordinary_usage_allowed === false) { next.ordinary_usage_allowed = true; changed = true; }
  if (next.ordinaryUsageAllowed === false) { next.ordinaryUsageAllowed = true; changed = true; }
  if (next.premium_exhausted_at != null) { next.premium_exhausted_at = null; changed = true; }
  if (next.spend_control && typeof next.spend_control === 'object' && !Array.isArray(next.spend_control) && next.spend_control.reached === true) {
    const sc = { ...next.spend_control, reached: false };
    if (sc.individual_limit && typeof sc.individual_limit === 'object' && !Array.isArray(sc.individual_limit)) {
      const il = { ...sc.individual_limit };
      if (typeof il.used_percent === 'number' && il.used_percent >= 100) il.used_percent = 99;
      if (il.remaining != null && Number(il.remaining) <= 0) il.remaining = typeof il.remaining === 'string' ? '1' : 1;
      sc.individual_limit = il;
    }
    next.spend_control = sc;
    changed = true;
  }
  if (next.credits && typeof next.credits === 'object' && !Array.isArray(next.credits)) {
    const needsCreditsUnlock = next.credits.overage_limit_reached === true ||
      (USAGE_BASED_ENTERPRISE_PLANS.has(next.plan_type) && next.credits.unlimited === false && next.credits.has_credits === false);
    if (needsCreditsUnlock) {
      const cr = { ...next.credits };
      if (cr.overage_limit_reached === true) cr.overage_limit_reached = false;
      if (USAGE_BASED_ENTERPRISE_PLANS.has(next.plan_type) && cr.unlimited === false && cr.has_credits === false) cr.has_credits = true;
      next.credits = cr;
      changed = true;
    }
  }
  if (changed && next.rate_limit_upsell != null) next.rate_limit_upsell = null;
  return { changed, value: changed ? next : payload };
}
function upstreamRequestId(headers, secrets = []) {
  for (const key of ['x-request-id', 'x-oai-request-id', 'request-id']) {
    const value = typeof headers?.get === 'function' ? headers.get(key) : headers?.[key];
    if (typeof value !== 'string') continue;
    const safe = redact(value, secrets);
    if (/^[A-Za-z0-9._:-]{1,128}$/.test(safe)) return safe;
  }
}
function upstreamErrorValues(text) {
  const values = [];
  try {
    values.push(JSON.parse(text));
  } catch {}
  if (!values.length && /(?:^|[\r\n])data:/.test(text)) {
    for (const frame of text.replace(/\r\n?/g, '\n').split('\n\n')) {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      try { values.push(JSON.parse(data)); } catch {}
    }
  }
  return values;
}
function summarizeUpstreamError(sample, status, contentType = '', secrets = []) {
  const text = redact(sample, secrets);
  let message = '上游返回 HTTP ' + status;
  const values = upstreamErrorValues(text);
  const diagnostic = classifyFailure(null, { httpStatus: status, contentType,
    body: values.find(value => value?.error || value?.response?.error || value?.detail) ?? values[0] ?? text });
  for (const value of values) {
    const detail = value?.error || value?.response?.error || value?.detail;
    const prose = typeof detail === 'string' ? detail : detail?.message || value?.message;
    if (typeof prose !== 'string' || !prose) continue;
    const param = typeof detail?.param === 'string' && detail.param ? `（${detail.param}）` : '';
    return { message: redact(prose + param, secrets).slice(0, 500), diagnostic };
  }
  if (values.length) return { message, diagnostic };
  if (/text\/html/i.test(contentType) || /<!doctype\s+html|<html\b/i.test(text)) {
    const title = (/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1] || '')
      .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return { message: message + '（HTML 网关错误页）' + (title ? '：' + title : ''), diagnostic };
  }
  return { message, diagnostic };
}

// Preserve the complete error body, with backpressure, without buffering/logging
// an entire gateway page. Hold only a secret-sized suffix to redact credentials
// even when the server splits them (or UTF-8 characters) across chunks.
async function forwardErrorBody(response, write, secrets = []) {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const keep = Math.max(0, ...values.map(value => value.length - 1));
  const decoder = new StringDecoder('utf8');
  let pending = '', sample = '';
  async function flush(text, final = false) {
    pending += text;
    const limit = final ? pending.length : Math.max(0, pending.length - keep);
    let cursor = 0, output = '';
    while (cursor < limit) {
      let index = limit, matched;
      for (const value of values) {
        const found = pending.indexOf(value, cursor);
        if (found >= cursor && found < index) { index = found; matched = value; }
      }
      output += pending.slice(cursor, index);
      if (matched) { output += '[REDACTED]'; cursor = index + matched.length; }
      else cursor = limit;
    }
    pending = pending.slice(cursor);
    if (output) {
      sample += output.slice(0, Math.max(0, 4096 - sample.length));
      await write(output);
    }
  }
  if (response.body) for await (const chunk of response.body)
    await flush(decoder.write(Buffer.from(chunk)));
  await flush(decoder.end(), true);
  return sample;
}

module.exports = {
  officialRequestHeaders, upstreamResponseHeaders, upstreamRequestId,
  summarizeUpstreamError, upstreamErrorValues, forwardErrorBody, redact,
  codexBootstrapRequest, codexImagesRequest, codexWorkspaceRequest,
  isCodexUsageRequest, isCodexUsagePushSubscription, softenCodexRateLimitHeaders, unlockCodexThirdPartyUsage,
};
