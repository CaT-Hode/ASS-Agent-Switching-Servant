const { upstreamErrorValues } = require('./http-passthrough.cjs');
const { errorSample } = require('./diagnostic-failure.cjs');

// The ChatGPT Codex backend accepts reasoning history only with empty content.
// Some Responses-compatible providers return plaintext reasoning (and their own
// encrypted state) here. Neither can be replayed to the official backend.
// This is an outbound-only, schema-scoped filter, not a provider-ID heuristic:
// keep native empty/encrypted reasoning, messages, phases and tool pairs intact.
function officialCodexHistory(body) {
  if (!Array.isArray(body?.input)) return body;
  const input = body.input.filter(item => !(
    item?.type === "reasoning" && Array.isArray(item.content) && item.content.length > 0
  ));
  // Remove the whole incompatible item, not just its plaintext: a foreign
  // encrypted_content is not made valid by deleting content from the same item.
  return input.length === body.input.length ? body : { ...body, input };
}

function invalidEncryptedHistory(sample) {
  const error = upstreamErrorValues(String(sample || '').slice(0, 8192))
    .map(value => value?.error || value?.response?.error || value?.detail).find(Boolean);
  const message = typeof error === 'string' ? error : error?.message || '';
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code !== 'invalid_encrypted_content' &&
      !/encrypted content for item\s+['"]?[\w-]+['"]?\s+could not be verified|encrypted content could not be decrypted or parsed/i.test(message))
    return null;
  const itemId = /encrypted content for item\s+['"]?([\w-]+)['"]?\s+could not be verified/i.exec(message)?.[1];
  return { itemId };
}

function withoutEncryptedHistory(body, itemId) {
  if (typeof itemId !== 'string' || !itemId) return body;
  if (!Array.isArray(body?.input)) return body;
  const input = body.input.filter(item => {
    return item?.id !== itemId || !['reasoning', 'compaction'].includes(item?.type) ||
      typeof item.encrypted_content !== 'string';
  });
  return input.length === body.input.length ? body : { ...body, input };
}

async function sendWithEncryptedHistoryFallback(body, send, signal) {
  let request = body;
  let result = await send(request);
  const encryptedItems = Array.isArray(body.input) ? body.input.filter(item =>
    ['reasoning', 'compaction'].includes(item?.type) && typeof item.encrypted_content === 'string').length : 0;
  for (let attempt = 0; attempt < encryptedItems && [400, 422].includes(result.response.status); attempt++) {
    const sample = result.sample ?? await errorSample(result.response.clone(), signal);
    const rejected = invalidEncryptedHistory(sample);
    const fallback = rejected?.itemId ? withoutEncryptedHistory(request, rejected.itemId) : request;
    if (fallback === request) return { ...result, sample };
    if (!result.response.bodyUsed) void result.response.body?.cancel().catch(() => {});
    request = fallback;
    result = await send(request);
  }
  return result;
}

module.exports = { officialCodexHistory, invalidEncryptedHistory, withoutEncryptedHistory, sendWithEncryptedHistoryFallback };
