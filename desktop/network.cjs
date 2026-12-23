const { execFile } = require('node:child_process');
const path = require('node:path');
const { isLoopbackHost } = require('../core/loopback.cjs');
let direct;
const agents = new Map();
const systemRoutes = new Map();
// A system proxy can be enabled for one request and become unavailable on the
// next one. Keep a short-lived per-origin preference after an actual response
// so we do not repeat a known failed path for every Codex request. The
// preference is deliberately short and is invalidated whenever the preferred
// transport fails, allowing a later proxy state change to recover automatically.
const adaptiveRoutes = new Map();
const ADAPTIVE_ROUTE_TTL = 5 * 60_000;
const ADAPTIVE_REPROBE = 60_000;
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_TIMED_OUT', 'ERR_NETWORK_CHANGED', 'ERR_INTERNET_DISCONNECTED',
]);
const systemLookup = `$ErrorActionPreference='Stop'
$destination=[Uri]$env:ASS_PROXY_DESTINATION
$proxy=[Net.WebRequest]::GetSystemWebProxy().GetProxy($destination)
if ($proxy -ne $destination) { [Console]::Write($proxy.AbsoluteUri) }`;
const lookupArgs = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(systemLookup, 'utf16le').toString('base64')];
let resolveNativeProxy;

function systemProxy(origin) {
  const now = Date.now();
  const cached = systemRoutes.get(origin);
  if (cached && cached.until > now) return cached.value;
  const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const value = Promise.resolve(resolveNativeProxy?.(origin)).catch(() => null).then(native => {
    if (typeof native === 'string') return native;
    return new Promise((resolve, reject) => execFile(executable, lookupArgs, {
      windowsHide: true, timeout: 8000, env: { ...process.env, ASS_PROXY_DESTINATION: origin },
    }, (error, stdout) => error ? reject(Error('读取 Windows 系统代理失败')) : resolve(stdout.trim())));
  });
  if (systemRoutes.size >= 128) {
    const oldest = systemRoutes.keys().next().value;
    systemRoutes.delete(oldest);
  }
  systemRoutes.set(origin, { until: now + 60000, value });
  value.catch(() => {
    if (systemRoutes.get(origin)?.value === value) systemRoutes.delete(origin);
  });
  return value;
}

function proxy(uri) {
  if (!uri) return direct ??= new (require('undici').Agent)();
  if (!agents.has(uri)) agents.set(uri, new (require('undici').ProxyAgent)(uri));
  return agents.get(uri);
}

function fromPartition() {
  let mode = 'system';
  let dispatcher;
  return {
    setProxy(options) {
      mode = options.mode;
      if (mode === 'fixed_servers') dispatcher = proxy(options.proxyRules);
      else dispatcher = undefined;
    },
    async fetch(input, options) {
      const url = new URL(input);
      const route = dispatcher || (mode === 'direct' || isLoopbackHost(url.hostname)
        ? proxy('') : proxy(await systemProxy(url.origin)));
      return fetch(input, { ...options, dispatcher: route });
    },
  };
}

function retryableNetworkError(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return false;
  const chain = [];
  for (let current = error; current && chain.length < 5; current = current.cause) chain.push(current);
  if (chain.some(current => RETRYABLE_NETWORK_CODES.has(String(current.code || '').toUpperCase()))) return true;
  return /fetch failed|proxy connection|tunnel connection|socket|connect(?:ion)? timed? ?out|network/i
    .test(chain.map(current => String(current.message || '')).join(' '));
}

function officialOpenAiHost(url) {
  const hostname = url.hostname.toLowerCase();
  return hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com') ||
    hostname === 'api.openai.com' || hostname.endsWith('.openai.com');
}

async function responseSample(response) {
  if (!response?.body || typeof response.clone !== 'function') return '';
  let reader;
  try {
    reader = response.clone().body?.getReader();
    if (!reader) return '';
    const chunks = [];
    let size = 0;
    while (size < 8192) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value).subarray(0, 8192 - size);
      chunks.push(chunk); size += chunk.length;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch { return ''; }
  finally { try { await reader?.cancel(); } catch {} }
}

async function retryableResponse(response, url) {
  if (!response) return false;
  // These are commonly emitted by a dead or stale HTTP/SOCKS tunnel. The
  // alternate path can still reach the real upstream and is safe to try
  // before the response body is exposed to the caller.
  if ([407, 502, 503, 504].includes(response.status)) return true;
  // ChatGPT can reject the proxy's egress IP while the direct egress is
  // authorized. Limit this retry to the official OpenAI host and the explicit
  // IP/network wording so ordinary invalid-token 401s are not replayed.
  if (![401, 403].includes(response.status) || !officialOpenAiHost(url)) return false;
  const sample = await responseSample(response);
  return /(?:ip|network|region|country)[^\r\n]{0,160}(?:not authorized|not allowed|blocked)|(?:not authorized|not allowed)[^\r\n]{0,160}(?:ip|network|region|country)/i.test(sample);
}

async function cancelResponse(response) {
  try { await response?.body?.cancel(); } catch {}
}

function adaptiveOrder(url) {
  const origin = new URL(url).origin;
  const cached = adaptiveRoutes.get(origin);
  const now = Date.now();
  if (cached && cached.mode === 'system' && cached.until > now) return ['system', 'direct'];
  if (cached && cached.mode === 'direct' && cached.reprobeAt > now) return ['direct', 'system'];
  if (cached) adaptiveRoutes.delete(origin);
  // Try the configured system route first. It may resolve to a direct Agent
  // when Windows has no proxy, and it is the only viable path on networks that
  // require an enterprise proxy. Direct is the recovery path when that proxy
  // is stale or was just disabled.
  return ['system', 'direct'];
}

async function adaptiveFetch(systemSession, directSession, input, options = {}) {
  const url = new URL(input);
  const modes = adaptiveOrder(url);
  let lastError;
  for (let index = 0; index < modes.length; index++) {
    const mode = modes[index];
    const session = mode === 'system' ? systemSession : directSession;
    try {
      const response = await session.fetch(input, options);
      if (index + 1 < modes.length && await retryableResponse(response, url)) {
        await cancelResponse(response);
        adaptiveRoutes.set(url.origin, { mode: mode === 'system' ? 'direct' : 'system', until: Date.now() + ADAPTIVE_REPROBE,
          reprobeAt: Date.now() + ADAPTIVE_REPROBE });
        continue;
      }
      adaptiveRoutes.set(url.origin, { mode, until: Date.now() + ADAPTIVE_ROUTE_TTL,
        reprobeAt: Date.now() + ADAPTIVE_ROUTE_TTL });
      return response;
    } catch (error) {
      lastError = error;
      if (!retryableNetworkError(error, options.signal)) throw error;
      adaptiveRoutes.delete(url.origin);
    }
  }
  throw lastError;
}

module.exports = {
  fromPartition,
  adaptiveFetch,
  resetAdaptiveNetwork: () => adaptiveRoutes.clear(),
  setNativeProxyResolver: resolver => { resolveNativeProxy = resolver; },
};
