const { errorSample } = require('./diagnostic-failure.cjs');
const { upstreamErrorValues } = require('./http-passthrough.cjs');

function withoutInputItem(body, type) {
  if (!Array.isArray(body.input)) return body;
  const input = body.input.filter(item => item?.type !== type);
  if (input.length === body.input.length) return body;
  // Standard Codex sends the active declarations separately. For a Lite-only
  // prompt, the first declaration item is the current request prefix.
  const tools = type === 'additional_tools' && body.tools == null
    ? body.input.find(item => item?.type === type)?.tools : undefined;
  return { ...body, input, ...(Array.isArray(tools) ? { tools } : {}) };
}

function withoutField(body, field, key) {
  if (!Object.hasOwn(body, field) || (key && !Object.hasOwn(body[field] || {}, key))) return body;
  const next = { ...body };
  if (key) {
    const options = { ...body[field] };
    delete options[key];
    if (Object.keys(options).length) return { ...next, [field]: options };
  }
  delete next[field];
  return next;
}

const outputReplay = 'output.encrypted_content';
const customTools = 'custom_tools';
const customCallTypes = new Set(['custom_tool_call', 'custom_tool_call_output']);
const responsesFields = {
  configuration_update: body => withoutInputItem(body, 'configuration_update'),
  additional_tools: body => withoutInputItem(body, 'additional_tools'),
  [outputReplay]: body => {
    if (!Array.isArray(body.include) || !body.include.includes(outputReplay)) return body;
    const include = body.include.filter(item => item !== outputReplay);
    return include.length ? { ...body, include } : withoutField(body, 'include');
  },
  'reasoning.summary': body => withoutField(body, 'reasoning', 'summary'),
  'stream_options.reasoning_summary_delivery': body => withoutField(body, 'stream_options', 'reasoning_summary_delivery'),
  client_metadata: body => withoutField(body, 'client_metadata'),
};
const chatFields = {
  'stream_options.include_usage': body => withoutField(body, 'stream_options', 'include_usage'),
};
function stripAnthropicCacheControl(body) {
  if (!body || typeof body !== 'object') return body;
  let changed = false;
  const stripBlock = block => {
    if (!block || typeof block !== 'object' || !Object.hasOwn(block, 'cache_control')) return block;
    changed = true;
    const { cache_control: _, ...rest } = block;
    return rest;
  };
  const next = { ...body };
  if (Array.isArray(next.system)) {
    const sys = next.system.map(stripBlock);
    if (changed) next.system = sys;
  }
  if (Array.isArray(next.tools)) {
    const prev = changed;
    const tools = next.tools.map(stripBlock);
    if (changed !== prev) next.tools = tools;
  }
  if (Array.isArray(next.messages)) {
    const prev = changed;
    const messages = next.messages.map(msg => {
      if (!msg || !Array.isArray(msg.content)) return msg;
      const before = changed;
      const content = msg.content.map(stripBlock);
      return changed !== before ? { ...msg, content } : msg;
    });
    if (changed !== prev) next.messages = messages;
  }
  return changed ? next : body;
}
function stripAnthropicThinkingBlocks(body, mode = 'auto') {
  if (!body || typeof body !== 'object' || mode === 'off' || !Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = body.messages.map(msg => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
    const filtered = msg.content.filter(block => {
      if (!block || typeof block !== 'object') return true;
      if (block.type === 'thinking') {
        if (mode === 'strip') { changed = true; return false; }
        const valid = typeof block.thinking === 'string' && typeof block.signature === 'string' && block.signature.trim().length > 0;
        if (!valid) { changed = true; return false; }
        return true;
      }
      if (block.type === 'redacted_thinking') {
        if (mode === 'strip') { changed = true; return false; }
        const valid = typeof block.data === 'string' && block.data.trim().length > 0;
        if (!valid) { changed = true; return false; }
        return true;
      }
      return true;
    });
    if (filtered.length === msg.content.length) return msg;
    return { ...msg, content: filtered.length ? filtered : [{ type: 'text', text: ' ' }] };
  });
  return changed ? { ...body, messages } : body;
}
function deleteDottedPath(target, dotted) {
  const parts = String(dotted || '').split('.').filter(Boolean);
  if (!parts.length) return target;
  if (parts.length === 1) return withoutField(target, parts[0]);
  const [head, ...rest] = parts;
  if (!target || typeof target !== 'object' || !Object.hasOwn(target, head)) return target;
  const child = target[head];
  if (!child || typeof child !== 'object' || Array.isArray(child)) return target;
  const updated = deleteDottedPath(child, rest.join('.'));
  if (updated === child) return target;
  const next = { ...target };
  if (Object.keys(updated).length) next[head] = updated;
  else delete next[head];
  return next;
}
function mergeExtraBody(target, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return target;
  const next = { ...target };
  for (const [key, value] of Object.entries(extra)) {
    if (['model', 'stream', 'messages', 'input', '__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        next[key] && typeof next[key] === 'object' && !Array.isArray(next[key])) {
      next[key] = { ...next[key], ...structuredClone(value) };
    } else {
      next[key] = structuredClone(value);
    }
  }
  return next;
}
function applyBodyOverrides(body, model) {
  if (!body || typeof body !== 'object' || !model) return body;
  let next = body;
  if (model.extraBody && typeof model.extraBody === 'object' && !Array.isArray(model.extraBody))
    next = mergeExtraBody(next, model.extraBody);
  if (Array.isArray(model.stripFields)) {
    for (const field of model.stripFields) {
      const root = String(field || '').split('.')[0];
      if (['model', 'stream', 'messages', 'input', 'tools', 'tool_choice'].includes(root)) continue;
      next = deleteDottedPath(next, field);
    }
  }
  return next;
}
const anthropicFields = {
  cache_control: stripAnthropicCacheControl,
  thinking_signature: body => stripAnthropicThinkingBlocks(body, 'strip'),
};
const essentialFields = new Set([
  'model', 'stream', 'input', 'messages', 'system', 'instructions', 'prompt',
  'previous_response_id', 'conversation', 'tools', 'tool_choice', 'parallel_tool_calls',
  'response_format', 'text', 'output_config',
]);
const replaceableOptions = new Set([
  'reasoning', 'reasoning_effort', 'thinking', 'thinking_budget', 'stream_options',
  'service_tier', 'temperature', 'top_p', 'top_k', 'seed', 'verbosity', 'metadata',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens',
]);
const rejectedParameterCodes = new Set(['unknown_parameter', 'unsupported_parameter', 'unrecognized_parameter']);

function replaceField(body, field, protocol, attempted) {
  if (protocol === 'openai-chat' && ['max_tokens', 'max_completion_tokens'].includes(field)) {
    const alias = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
    if (!Object.hasOwn(body, alias) && !attempted.has('replace:' + alias))
      return { ...withoutField(body, field), [alias]: body[field] };
  }
  return withoutField(body, field);
}

function rejectField(value, body, candidates) {
  let error = value?.error || value?.response?.error || value?.detail || value;
  const message = typeof error === 'string' ? error : error?.message;
  const wrapped = /^\s*Request Error[（(]\s*(\{[\s\S]*\})[）)]\s*$/i.exec(message || '')?.[1] ??
    (/^\s*Request Error\s*$/i.test(message || '') && typeof error?.param === 'string' ? error.param : undefined);
  if (wrapped) {
    try { error = JSON.parse(wrapped)?.error || error; } catch {}
  }
  const prose = typeof error === 'string' ? error : error?.message || '';
  const fields = [], replace = [];
  const item = /^\s*(?:input item type|unsupported input item type:)\s*['"](\w+)['"](?:\s+is\s+(?:not supported|unsupported)\b|[.!]?\s*$)/i.exec(prose);
  if (item) fields.push(customCallTypes.has(item[1]) ? customTools : item[1]);
  const customName = /^\s*input\[(\d+)\]\.name:\s*only apply_patch custom calls are supported\b/i.exec(prose);
  if (customName) {
    const call = body.input?.[Number(customName[1])];
    if (call?.type === 'custom_tool_call' && call.name !== 'apply_patch') fields.push(customTools);
  }
  if (/^\s*additional_tools requires x-openai-internal-codex-responses-lite=true\b/i.test(prose)) fields.push('additional_tools');
  if (/^\s*include value ['"]output\.encrypted_content['"] (?:cannot be produced|is (?:not supported|unsupported))\b/i.test(prose)) fields.push(outputReplay);
  if (/\bcache_control\b/i.test(prose) && /(?:unknown|unsupported|unrecognized|extra|invalid|not permitted|unexpected)/i.test(prose))
    fields.push('cache_control');
  if (/(?:invalid\s+['"]?signature['"]?\s+in\s+['"]?thinking['"]?\s+block|thinking\s+blocks?\s+cannot\s+be\s+modified|signature\s+(?:is\s+)?required.*thinking|thinking.*invalid\s+signature)/i.test(prose))
    fields.push('thinking_signature');

  const unknown = /^\s*(?:Unknown (?:parameter|field)|Unrecognized (?:request argument|field)|Unsupported (?:parameter|field))\s*:\s*(?:(['"])([\w.\[\]-]+)\1|([\w.\[\]-]+?)(?=[.:]?(?:\s|$)))/i.exec(prose);
  const unsupported = /^\s*(?:parameter\s+|field\s+)?['"]?([\w.\[\]-]+)['"]?\s+(?:is\s+)?(?:not supported|unsupported)\b/i.exec(prose);
  if (unknown) replace.push(unknown[2] || unknown[3]);
  if (unsupported) replace.push(unsupported[1]);
  if (rejectedParameterCodes.has(error?.code)) replace.push(error.param);
  const invalid = /^\s*([\w.\[\]-]+):\s*(?:extra inputs? (?:are |is )?not permitted|unknown (?:field|parameter)|unsupported (?:field|parameter))/i.exec(prose);
  if (invalid) replace.push(invalid[1]);
  if (/^(?:Unsupported|Invalid) value\s*:/i.test(prose) ||
      ['unsupported_value', 'invalid_value'].includes(error?.code)) {
    const index = /^input\[(\d+)\]\.type$/.exec(error?.param);
    if (index) {
      const type = body.input?.[Number(index[1])]?.type;
      fields.push(customCallTypes.has(type) ? customTools : type);
    }
    const include = /^include(?:\[(\d+)\])?$/.exec(error?.param);
    if (include && (include[1] == null || body.include?.[Number(include[1])] === outputReplay) &&
        /['"]output\.encrypted_content['"]/.test(prose)) fields.push(outputReplay);
  }
  if (['unsupported_value', 'invalid_type'].includes(error?.code) || /^\s*(?:Unsupported value|Invalid type)(?:\s*:|\s+for\b)/i.test(prose)) {
    const param = error?.param || /^\s*(?:Unsupported value|Invalid type)\s+for\s+['"]([\w.\[\]-]+)['"]/i.exec(prose)?.[1];
    if (typeof param === 'string' && replaceableOptions.has(param.split(/[.\[]/, 1)[0])) replace.push(param);
  }
  if (Array.isArray(value?.detail)) for (const detail of value.detail) {
    if (!Array.isArray(detail?.loc)) continue;
    const path = detail.loc[0] === 'body' ? detail.loc.slice(1) : detail.loc;
    if (detail.type === 'extra_forbidden' ||
        replaceableOptions.has(path[0]) && /^(?:literal_error|enum|(?:string|int|float|bool|dict|list)_type)$/.test(detail.type))
      replace.push(path.join('.'));
  }
  for (const field of [...fields, ...replace]) {
    if (candidates.has(field)) return field;
    // A rejection of the container can be handled when it contains just the
    // optional member we know how to remove.
    if (field === 'stream_options' && Object.keys(body.stream_options || {}).length === 1) {
      const member = `stream_options.${Object.keys(body.stream_options)[0]}`;
      if (candidates.has(member)) return member;
    }
  }
  for (const reported of replace) {
    if (typeof reported !== 'string') continue;
    const field = reported.split(/[.\[]/, 1)[0];
    if (!/^[a-z][\w-]{0,79}$/i.test(field) || essentialFields.has(field) ||
        !Object.hasOwn(body, field)) continue;
    if (reported === field || replaceableOptions.has(field)) return 'replace:' + field;
  }
}

class ProtocolCompatibility {
  constructor() { this.rejections = new Map(); }

  async send(body, send, { provider, url, protocol, codex, signal, bridgeResponsesTools }) {
    if (!provider || !['openai-chat', 'openai-responses', 'anthropic'].includes(protocol))
      return { response: await send(body) };
    const fields = protocol === 'openai-chat' ? chatFields
      : protocol === 'anthropic' ? anthropicFields
      : protocol === 'openai-responses' && codex ? responsesFields : {};
    const key = JSON.stringify([provider.id, url, protocol, !!codex, body.model]);
    const entry = this.rejections.get(key);
    const learned = new Set(entry?.until > Date.now() ? entry.fields : []);
    const attempted = new Set();
    let request = body;
    let bridge;
    const canBridge = () => bridgeResponsesTools && !bridge && (
      Array.isArray(request.input) && request.input.some(item => customCallTypes.has(item?.type)) ||
      Array.isArray(request.tools) && request.tools.some(tool => tool?.type === 'custom' || tool?.type === 'namespace')
    );
    const apply = field => {
      if (field.startsWith('replace:')) {
        const name = field.slice(8);
        return Object.hasOwn(request, name) ? replaceField(request, name, protocol, attempted) : request;
      }
      if (field !== customTools) return fields[field](request);
      if (!canBridge()) return request;
      bridge = bridgeResponsesTools(request);
      return bridge.request;
    };
    for (const field of learned) {
      request = apply(field);
      attempted.add(field);
    }

    for (let retries = 0; ; retries++) {
      const response = await send(request);
      if (response.ok && attempted.size > learned.size) {
        this.rejections.delete(key);
        if (this.rejections.size >= 256) this.rejections.delete(this.rejections.keys().next().value);
        this.rejections.set(key, { fields: [...attempted], until: Date.now() + 60 * 60 * 1000 });
      }
      if (![400, 422].includes(response.status)) return { response, bridge };
      if (retries >= 12) return { response, bridge };
      const candidates = new Map(Object.entries(fields).flatMap(([field, project]) => {
        const next = project(request);
        return next === request ? [] : [[field, next]];
      }));
      if (canBridge()) candidates.set(customTools, null);
      const sample = await errorSample(response, signal);
      signal?.throwIfAborted();
      const values = upstreamErrorValues(sample);
      const rejected = (values.length ? values : [sample]).map(value => rejectField(value, request, candidates)).find(Boolean);
      if (!rejected || attempted.has(rejected)) return { response, sample, bridge };
      request = candidates.get(rejected) ?? apply(rejected);
      attempted.add(rejected);
    }
  }
}

module.exports = {
  withoutInputItem,
  ProtocolCompatibility,
  stripAnthropicCacheControl,
  stripAnthropicThinkingBlocks,
  applyBodyOverrides,
};
