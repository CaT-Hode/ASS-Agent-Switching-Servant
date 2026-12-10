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

function rejectField(value, body, candidates) {
  const error = value?.error || value?.response?.error || value?.detail || value;
  const prose = typeof error === 'string' ? error : error?.message || '';
  const fields = [];
  const item = /^\s*(?:input item type|unsupported input item type:)\s*['"](\w+)['"](?:\s+is\s+(?:not supported|unsupported)\b|[.!]?\s*$)/i.exec(prose);
  if (item) fields.push(item[1]);
  if (/^\s*additional_tools requires x-openai-internal-codex-responses-lite=true\b/i.test(prose)) fields.push('additional_tools');
  if (/^\s*include value ['"]output\.encrypted_content['"] (?:cannot be produced|is (?:not supported|unsupported))\b/i.test(prose)) fields.push(outputReplay);

  const unknown = /^\s*(?:Unknown (?:parameter|field)|Unrecognized (?:request argument|field)|Unsupported (?:parameter|field))\s*:\s*(?:(['"])([\w.]+)\1|([\w.]+?)(?=[.:]?(?:\s|$)))/i.exec(prose);
  const unsupported = /^\s*(?:parameter\s+|field\s+)?['"]?([\w.]+)['"]?\s+(?:is\s+)?(?:not supported|unsupported)\b/i.exec(prose);
  if (unknown) fields.push(unknown[2] || unknown[3]);
  if (unsupported) fields.push(unsupported[1]);
  if (['unknown_parameter', 'unsupported_parameter', 'unrecognized_parameter'].includes(error?.code)) fields.push(error.param);
  if (/^Unsupported value\s*:/i.test(prose) || error?.code === 'unsupported_value') {
    const index = /^input\[(\d+)\]\.type$/.exec(error?.param);
    if (index) fields.push(body.input?.[Number(index[1])]?.type);
    const include = /^include(?:\[(\d+)\])?$/.exec(error?.param);
    if (include && (include[1] == null || body.include?.[Number(include[1])] === outputReplay) &&
        /['"]output\.encrypted_content['"]/.test(prose)) fields.push(outputReplay);
  }
  if (Array.isArray(value?.detail)) for (const detail of value.detail) {
    if (detail?.type !== 'extra_forbidden' || !Array.isArray(detail.loc)) continue;
    const path = detail.loc[0] === 'body' ? detail.loc.slice(1) : detail.loc;
    fields.push(path.join('.'));
  }
  for (const field of fields) {
    if (candidates.has(field)) return field;
    // A rejection of the container can be handled when it contains just the
    // optional member we know how to remove.
    if (field === 'stream_options' && Object.keys(body.stream_options || {}).length === 1) {
      const member = `stream_options.${Object.keys(body.stream_options)[0]}`;
      if (candidates.has(member)) return member;
    }
  }
}

class ProtocolCompatibility {
  constructor() { this.rejections = new Map(); }

  async send(body, send, { provider, url, protocol, codex, signal }) {
    const fields = protocol === 'openai-chat' ? chatFields
      : protocol === 'openai-responses' && codex ? responsesFields : null;
    if (!fields || !provider) return { response: await send(body) };
    const key = JSON.stringify([provider.id, url, body.model]);
    const entry = this.rejections.get(key);
    const learned = new Set(entry?.until > Date.now() ? entry.fields : []);
    let request = body;
    for (const field of learned) request = fields[field](request);

    for (;;) {
      const response = await send(request);
      if (![400, 422].includes(response.status)) return { response };
      const candidates = new Map(Object.entries(fields).flatMap(([field, project]) => {
        const next = project(request);
        return next === request ? [] : [[field, next]];
      }));
      if (!candidates.size) return { response };
      const sample = await errorSample(response, signal);
      signal?.throwIfAborted();
      const values = upstreamErrorValues(sample);
      const rejected = (values.length ? values : [sample]).map(value => rejectField(value, request, candidates)).find(Boolean);
      if (!rejected) return { response, sample };

      request = candidates.get(rejected);
      learned.add(rejected);
      this.rejections.delete(key);
      if (this.rejections.size >= 256) this.rejections.delete(this.rejections.keys().next().value);
      this.rejections.set(key, { fields: [...learned], until: Date.now() + 60 * 60 * 1000 });
    }
  }
}

module.exports = { withoutInputItem, ProtocolCompatibility };
