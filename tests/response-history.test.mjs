import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  officialCodexHistory,
  invalidEncryptedHistory,
  withoutEncryptedHistory,
  sendWithEncryptedHistoryFallback,
} = require('../core/response-history.cjs');

test('official Codex history removes plaintext reasoning and retains native encrypted reasoning', () => {
  const body = {
    input: [
      { type: 'reasoning', id: 'rs_plain', content: [{ type: 'reasoning_text', text: 'old thought' }] },
      { type: 'reasoning', id: 'rs_native', encrypted_content: 'opaque', content: [] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep' }] },
    ],
  };

  assert.deepEqual(officialCodexHistory(body).input, [body.input[1], body.input[2]]);
});

test('invalid encrypted history parser identifies the rejected item', () => {
  const sample = JSON.stringify({ error: {
    code: 'invalid_encrypted_content',
    message: 'The encrypted content for item rs_abc123 could not be verified. Reason: Encrypted content could not be decrypted or parsed.',
  } });
  assert.deepEqual(invalidEncryptedHistory(sample), { itemId: 'rs_abc123' });
  assert.equal(invalidEncryptedHistory(JSON.stringify({ error: { code: 'invalid_request_error', message: 'Bad request' } })), null);
});

test('encrypted-history retry removes opaque state and preserves messages and tool history', async () => {
  const body = {
    model: 'provider::new-model',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'question' }] },
      { type: 'reasoning', id: 'rs_bad', encrypted_content: 'old-model-state', content: [] },
      { type: 'function_call', id: 'call_1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'result' },
      { type: 'reasoning', id: 'rs_good', encrypted_content: 'other-state', content: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible answer' }] },
    ],
  };
  const seen = [];
  const invalidFor = itemId => new Response(JSON.stringify({ error: {
    code: 'invalid_encrypted_content',
    message: `The encrypted content for item ${itemId} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`,
  } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const result = await sendWithEncryptedHistoryFallback(body, async request => {
    seen.push(request);
    if (seen.length === 1) return { response: invalidFor('rs_bad') };
    if (seen.length === 2) return { response: invalidFor('rs_good') };
    return { response: new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) };
  });

  assert.equal(result.response.status, 200);
  assert.equal(seen.length, 3);
  assert.equal(seen[0], body);
  assert.equal(seen[1].model, body.model);
  assert.equal(seen[1].input.some(item => item.id === 'rs_bad'), false);
  assert.equal(seen[1].input.some(item => item.id === 'rs_good'), true);
  assert.deepEqual(seen[1].input.map(item => item.id || item.type), [
    'message', 'call_1', 'function_call_output', 'rs_good', 'message',
  ]);
  assert.equal(seen[2].input.some(item => item.id === 'rs_good'), false);
  assert.equal(seen[2].input.at(-1).content[0].text, 'visible answer');
  const bodyWithoutOpaqueState = { input: body.input.filter(item => !item.encrypted_content) };
  assert.equal(withoutEncryptedHistory(bodyWithoutOpaqueState), bodyWithoutOpaqueState);
});

test('targeted encrypted-history fallback retains unrelated state and only changes encrypted history', async () => {
  const body = { input: [
    { type: 'message', role: 'user', content: [] },
    { type: 'reasoning', id: 'rs_old', encrypted_content: 'opaque', content: [] },
    { type: 'compaction', id: 'cmp_old', encrypted_content: 'opaque' },
    { type: 'reasoning', id: 'rs_text', content: [{ type: 'reasoning_text', text: 'plain' }] },
  ] };
  const clean = withoutEncryptedHistory(body, 'cmp_old');
  assert.deepEqual(clean.input, [body.input[0], body.input[1], body.input[3]]);

  let calls = 0;
  const result = await sendWithEncryptedHistoryFallback(body, async request => {
    calls++;
    return calls === 1
      ? { response: new Response(JSON.stringify({ error: {
          code: 'invalid_encrypted_content', message: 'Encrypted content could not be decrypted or parsed.',
        } }), { status: 422 }) }
      : { response: new Response('{}', { status: 200 }) };
  });
  assert.equal(result.response.status, 422);
  assert.equal(calls, 1);
});

test('same-model history is kept unless the upstream rejects its encrypted content', async () => {
  const body = { input: [{ type: 'reasoning', id: 'rs_valid', encrypted_content: 'valid', content: [] }] };
  const result = await sendWithEncryptedHistoryFallback(body, async request => {
    assert.equal(request, body);
    return { response: new Response('{}', { status: 200 }) };
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.sample, undefined);
});

test('official encrypted history accepts SSE errors and keeps unrelated errors readable', async () => {
  const sample = 'event: response.failed\ndata: {"response":{"error":{"code":"invalid_encrypted_content","message":"The encrypted content for item rs_bad could not be verified"}}}\n\n';
  assert.equal(invalidEncryptedHistory(sample).itemId, 'rs_bad');
  const body = { input: [{ type: 'reasoning', id: 'rs_ok', encrypted_content: 'opaque' }] };
  const result = await sendWithEncryptedHistoryFallback(body, async () => ({ response: new Response('original error', { status: 400 }) }));
  assert.equal(await result.response.text(), 'original error');
});

test('official Lite compaction keeps all_turns through summary fallback and returns an encrypted checkpoint', async t => {
  const { Router } = require('../core/router.cjs');
  const calls = [];
  const lite = 'x-openai-internal-codex-responses-lite';
  const reasoning = { context: 'all_turns', effort: 'medium' };
  const router = new Router({ getState: () => ({ providers: [] }),
    compactionCrypto: { encryptString: Buffer.from, decryptString: b => b.toString() },
    fetchUpstream: async (_, init) => {
      calls.push(JSON.parse(init.body));
      assert.equal(init.headers[lite], 'true');
      if (calls.length === 1) return new Response('', { status: 400 });
      if (calls.at(-1).reasoning?.context !== 'all_turns' || calls.at(-1).parallel_tool_calls !== false)
        return Response.json({ error: { message: 'Responses-Lite requires all_turns and parallel_tool_calls=false' } }, { status: 400 });
      const response = { status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'checkpoint' }] }] };
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
  await router.start(0);
  t.after(() => router.stop());
  const reply = await fetch('http://127.0.0.1:' + router.port + '/clients/ASS/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', [lite]: 'true' },
    body: JSON.stringify({ model: 'gpt-fixture', stream: true, reasoning, input: [
      { type: 'message', role: 'user', content: 'keep me' }, { type: 'compaction_trigger' }] }),
  });
  assert.match(await reply.text(), /ass-compaction-v1:/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].reasoning, reasoning);
  assert.equal(calls[0].parallel_tool_calls, false);
  assert.equal(calls[1].reasoning.context, 'all_turns');
  assert.equal(calls[1].parallel_tool_calls, false);
  assert.equal(calls[1].input[0].content, 'keep me');
  assert.equal(calls[1].tools, undefined);
});

test('only active official Lite requests normalize reasoning context on every send', async t => {
  const { Router } = require('../core/router.cjs');
  const calls = [];
  const router = new Router({ getState: () => ({ providers: [] }), fetchUpstream: async (_, init) => {
    const body = JSON.parse(init.body);
    calls.push({ reasoning: body.reasoning, parallelToolCalls: body.parallel_tool_calls });
    if (body.input.length) return Response.json({ error: { code: 'invalid_encrypted_content',
      message: 'The encrypted content for item rs_bad could not be verified' } }, { status: 400 });
    return Response.json({ status: 'completed', output: [] });
  } });
  await router.start(0);
  t.after(() => router.stop());
  const post = async (lite, reasoning, input = [], parallelToolCalls) => {
    const headers = { authorization: 'Bearer fixture', 'content-type': 'application/json' };
    if (lite) headers['X-OpenAI-Internal-Codex-Responses-Lite'] = lite;
    const reply = await fetch('http://127.0.0.1:' + router.port + '/clients/ASS/v1/responses', {
      method: 'POST', headers, body: JSON.stringify({ model: 'gpt-fixture', stream: false, reasoning, input,
        ...(parallelToolCalls === undefined ? {} : { parallel_tool_calls: parallelToolCalls }) }),
    });
    assert.equal(reply.status, 200, await reply.text());
  };
  const original = { effort: 'high', summary: 'auto', context: 'last_turn' };
  await post('true', original, [{ type: 'reasoning', id: 'rs_bad', encrypted_content: 'opaque' }], true);
  await post('true');
  await post('false', original);
  await post();
  const normalized = { ...original, context: 'all_turns' };
  assert.deepEqual(calls, [
    { reasoning: normalized, parallelToolCalls: false },
    { reasoning: normalized, parallelToolCalls: false },
    { reasoning: { context: 'all_turns' }, parallelToolCalls: false },
    { reasoning: original, parallelToolCalls: undefined },
    { reasoning: undefined, parallelToolCalls: undefined },
  ]);
});
