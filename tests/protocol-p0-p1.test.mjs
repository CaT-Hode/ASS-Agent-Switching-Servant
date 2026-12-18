import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { convertRequest, translateStream } = require('../core/adapters.cjs');
const { rectifyAnthropicThinking } = require('../core/messages-adapter.cjs');
const { ProtocolCompatibility, applyBodyOverrides } = require('../core/protocol-compat.cjs');
const { protocolEndpoint, messagesTransport, filterAnthropicBetaHeader } = require('../core/provider-transport.cjs');
const { normalizeProvider, normalizeModel, codexModelId } = require('../core/models.cjs');
const { claudeModelEnv } = require('../core/accountless.cjs');

function sseStream(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    },
  });
}

test('P0-1a & P0-2: Responses -> Anthropic converts thinking modes and injects Prompt Cache breakpoints', () => {
  const baseBody = {
    model: 'claude-opus-4-7',
    instructions: 'System prompt',
    input: [
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: 'Turn 2' },
    ],
    tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
    reasoning: { effort: 'high' },
    max_output_tokens: 32000,
    temperature: 0.5,
  };

  // Adaptive Claude 4.7 (auto): thinking.adaptive + output_config.effort + prompt cache breakpoints
  const adaptive = convertRequest(baseBody, { model: 'claude-opus-4-7', maxOutputTokens: 64000 }, 'anthropic');
  assert.deepEqual(adaptive.thinking, { type: 'adaptive' });
  assert.deepEqual(adaptive.output_config, { effort: 'high' });
  assert.equal(Array.isArray(adaptive.system), true);
  assert.deepEqual(adaptive.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(adaptive.tools[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(adaptive.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(adaptive.messages[2].content[0].cache_control, { type: 'ephemeral' });

  // Older Claude 4.5 (auto -> budget): explicit thinking.enabled + budget_tokens, non-1 temperature removed
  const budget = convertRequest(
    { ...baseBody, model: 'claude-sonnet-4-5' },
    { model: 'claude-sonnet-4-5', maxOutputTokens: 32000 },
    'anthropic',
  );
  assert.deepEqual(budget.thinking, { type: 'enabled', budget_tokens: 16384 });
  assert.equal(budget.temperature, undefined);

  // promptCache: off & thinkingMode: off
  const disabled = convertRequest(baseBody, { model: 'claude-opus-4-7', promptCache: 'off', thinkingMode: 'off' }, 'anthropic');
  assert.equal(typeof disabled.system, 'string');
  assert.equal(disabled.tools[0].cache_control, undefined);
  assert.equal(disabled.thinking, undefined);
  assert.equal(disabled.output_config, undefined);
});

test('P0-1b: Anthropic -> Responses streams thinking blocks into reasoning_text deltas', async () => {
  const stream = sseStream([
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":5}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  const events = [];
  for await (const ev of translateStream(stream, 'anthropic', 'claude-opus-4-7', { includeReasoning: true })) {
    events.push(ev);
  }
  const reasoningDeltas = events.filter((e) => e.type === 'response.reasoning_text.delta').map((e) => e.delta).join('');
  const textDeltas = events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join('');
  const completed = events.find((e) => e.type === 'response.completed');
  assert.equal(reasoningDeltas, 'step 1');
  assert.equal(textDeltas, 'answer');
  assert.equal(completed.response.usage.input_tokens_details.cached_tokens, 5);
});

test('P0-1c: Chat <think>...</think> tags split cleanly across chunk boundaries and can be disabled', async () => {
  const makeChunks = () => sseStream([
    'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"nk>plan A</th"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ink>\\n\\nFinal text"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  const parsed = [];
  for await (const ev of translateStream(makeChunks(), 'openai-chat', 'qwen3-thinking', { includeReasoning: true, parseThinkTags: true })) {
    parsed.push(ev);
  }
  assert.equal(parsed.filter((e) => e.type === 'response.reasoning_text.delta').map((e) => e.delta).join(''), 'plan A');
  assert.equal(parsed.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join(''), 'Final text');

  const raw = [];
  for await (const ev of translateStream(makeChunks(), 'openai-chat', 'qwen3-thinking', { includeReasoning: true, parseThinkTags: false })) {
    raw.push(ev);
  }
  assert.equal(raw.filter((e) => e.type === 'response.reasoning_text.delta').length, 0);
  assert.equal(raw.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join(''), '<think>plan A</think>\n\nFinal text');
});

test('P0-1d: Chat reasoningReplay respects auto/always/never', () => {
  const body = {
    model: 'deepseek-reasoner',
    input: [
      { role: 'user', content: 'hi' },
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'chain' }] },
      { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  };
  const autoDeepSeek = convertRequest(body, { model: 'deepseek-reasoner' }, 'openai-chat');
  assert.equal(autoDeepSeek.messages.find((m) => m.role === 'assistant').reasoning_content, 'chain');

  const neverReplay = convertRequest(body, { model: 'deepseek-reasoner', reasoningReplay: 'never' }, 'openai-chat');
  assert.equal(neverReplay.messages.find((m) => m.role === 'assistant').reasoning_content, undefined);

  const alwaysGeneric = convertRequest({ ...body, model: 'custom-model' }, { model: 'custom-model', reasoningReplay: 'always' }, 'openai-chat');
  assert.equal(alwaysGeneric.messages.find((m) => m.role === 'assistant').reasoning_content, 'chain');
});

test('P0-1e & P0-2 auto-recovery: Claude thinking signature rectifier and cache_control stripping', async () => {
  const body = {
    model: 'claude-opus-4-7',
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'stale no sig' },
          { type: 'thinking', thinking: 'valid', signature: 'sig_ok' },
          { type: 'text', text: 'ans' },
        ],
      },
      { role: 'user', content: 'next' },
    ],
  };
  const autoRect = rectifyAnthropicThinking(body, 'auto');
  assert.equal(autoRect.messages[1].content.length, 2);
  assert.equal(autoRect.messages[1].content[0].signature, 'sig_ok');

  const stripRect = rectifyAnthropicThinking(body, 'strip');
  assert.deepEqual(stripRect.messages[1].content, [{ type: 'text', text: 'ans' }]);

  const compat = new ProtocolCompatibility();
  const seen = [];
  const res = await compat.send(autoRect, async (reqBody) => {
    seen.push(structuredClone(reqBody));
    if (seen.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unknown field: cache_control' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    if (seen.length === 2) {
      return new Response(JSON.stringify({ error: { message: "Invalid 'signature' in 'thinking' block" } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }, { provider: { id: 'p1' }, url: 'https://relay.example/v1/messages', protocol: 'anthropic' });
  assert.equal(res.response.status, 200);
  assert.equal(seen.length, 3);
  assert.equal(seen[1].system[0].cache_control, undefined);
  assert.deepEqual(seen[2].messages[1].content, [{ type: 'text', text: 'ans' }]);
});

test('P0-3: filterAnthropicBetaHeader handles official passthrough, auto private-flag stripping, safe-only, and strip', () => {
  const beta = 'claude-code-20250219,prompt-caching-2024-07-31,interleaved-thinking-2025-05-14,custom-beta,oauth-2025-04-20';
  assert.equal(filterAnthropicBetaHeader(beta, { baseUrl: 'https://api.anthropic.com' }), beta);
  assert.equal(
    filterAnthropicBetaHeader(beta, { baseUrl: 'https://relay.example/v1' }),
    'prompt-caching-2024-07-31,interleaved-thinking-2025-05-14,custom-beta',
  );
  assert.equal(
    filterAnthropicBetaHeader(beta, { baseUrl: 'https://relay.example/v1', anthropicBetaMode: 'safe-only' }),
    'prompt-caching-2024-07-31,interleaved-thinking-2025-05-14',
  );
  assert.equal(filterAnthropicBetaHeader(beta, { baseUrl: 'https://relay.example/v1', anthropicBetaMode: 'passthrough' }), beta);
  assert.equal(filterAnthropicBetaHeader(beta, { baseUrl: 'https://api.anthropic.com', anthropicBetaMode: 'strip' }), undefined);
});

test('P1-1 & P1-2: custom protocolPaths, extraBody, and stripFields validate and apply cleanly', () => {
  const p = normalizeProvider({
    name: 'Relay',
    baseUrl: 'https://relay.example/v1',
    wireApi: 'openai-chat',
    anthropicBetaMode: 'strip',
    protocolPaths: {
      anthropic: '/custom-claude/v1/messages',
      'openai-responses': 'https://resp.relay.example/v2/responses',
    },
    models: [{
      model: 'demo',
      extraBody: '{"enable_thinking":true,"provider":{"order":["deepinfra"]}}',
      stripFields: 'temperature, reasoning.summary',
    }],
  });
  assert.equal(protocolEndpoint(p, 'anthropic'), 'https://relay.example/custom-claude/v1/messages');
  assert.equal(messagesTransport(p, { wireApi: 'anthropic' }).url, 'https://relay.example/custom-claude/v1/messages');
  assert.equal(protocolEndpoint(p, 'openai-responses'), 'https://resp.relay.example/v2/responses');

  const patched = applyBodyOverrides({
    model: 'demo',
    stream: true,
    temperature: 0.7,
    reasoning: { effort: 'high', summary: 'auto' },
    provider: { allow_fallbacks: false },
  }, p.models[0]);
  assert.equal(patched.enable_thinking, true);
  assert.deepEqual(patched.provider, { allow_fallbacks: false, order: ['deepinfra'] });
  assert.equal(patched.temperature, undefined);
  assert.deepEqual(patched.reasoning, { effort: 'high' });

  assert.throws(() => normalizeModel({ model: 'x', extraBody: '{"model":"hijack"}' }, p), /不允许覆盖关键路由字段/);
  assert.throws(() => normalizeModel({ model: 'x', stripFields: 'messages' }, p), /不允许禁用关键协议字段/);
});

test('P1-3: claudeModelEnv maps Sonnet/AutoMode, Haiku/Subagent, and Opus role slots independently', () => {
  const p = normalizeProvider({
    id: 'p1',
    name: 'Relay',
    baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test',
    wireApi: 'anthropic',
    models: [
      { model: 'claude-sonnet-4-6', contextWindow: 1000000 },
      { model: 'claude-haiku-4-5', contextWindow: 200000 },
      { model: 'claude-opus-4-7', contextWindow: 1000000 },
    ],
  });
  const sonnetId = codexModelId('p1', 'claude-sonnet-4-6');
  const haikuId = codexModelId('p1', 'claude-haiku-4-5');
  const opusId = codexModelId('p1', 'claude-opus-4-7');
  const env = claudeModelEnv([p], sonnetId, sonnetId, { haikuModel: haikuId, opusModel: opusId });
  assert.equal(env.ANTHROPIC_MODEL, sonnetId + '[1m]');
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, sonnetId + '[1m]');
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, haikuId);
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, haikuId);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, opusId + '[1m]');
});
