import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Router } = require('../core/router.cjs');
const { codexModelId } = require('../core/models.cjs');

const provider = {
  id: 'claude-discovery-fixture', name: 'Claude discovery fixture', enabled: true,
  baseUrl: 'https://claude-discovery.invalid/v1', apiKey: 'fixture-upstream-key',
  models: ['openai-chat', 'openai-responses', 'anthropic'].map(wireApi => ({
    model: wireApi, enabled: true, wireApi,
  })),
};
const prompt = { role: 'user', content: 'Find and read the fixture marker.' };
const searchTool = { name: 'ToolSearch', description: 'Find deferred tools', input_schema: {
  type: 'object', required: ['query'], properties: { query: { type: 'string' } },
} };
const local = { name: 'local_fixture', input_schema: { type: 'object' } };
const peek = { name: 'mcp__fixture__peek', defer_loading: true, input_schema: { type: 'object' } };
const unused = { ...peek, name: 'mcp__fixture__unused' };
const tools = [searchTool, local, peek, unused];
const search = { type: 'tool_use', id: 'toolu_fixture_search', name: searchTool.name,
  input: { query: `select:${peek.name}` } };
const read = { type: 'tool_use', id: 'toolu_fixture_read', name: peek.name, input: {} };
const searchResult = { type: 'tool_result', tool_use_id: search.id, content: [
  { type: 'text', text: 'Found fixture tool.' },
  { type: 'tool_reference', tool_name: peek.name },
] };
const marker = 'The fixture marker is jade.';

function upstreamReply(protocol, tool) {
  if (protocol === 'anthropic') return Response.json({ type: 'message', role: 'assistant', content: [{ type: 'text', text: marker }], stop_reason: 'end_turn' });
  const argumentsJSON = tool && JSON.stringify(tool.input);
  if (protocol === 'openai-chat') {
    const delta = tool ? { ...(tool.reasoning ? { reasoning_content: tool.reasoning } : {}),
      tool_calls: [{ index: 0, type: 'function', id: tool.id,
      function: { name: tool.name, arguments: argumentsJSON } }] } : { content: marker };
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } });
  }
  const item = tool ? { type: 'function_call', id: `fc_${tool.id}`, call_id: tool.id, name: tool.name,
    arguments: argumentsJSON, status: 'completed' } : { type: 'message', id: 'msg_fixture', role: 'assistant',
    content: [{ type: 'output_text', text: marker }], status: 'completed' };
  const output = tool?.reasoning ? [{ type: 'reasoning', id: 'rs_fixture', status: 'completed',
    content: [{ type: 'reasoning_text', text: tool.reasoning }] }, item] : [item];
  return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
}

async function startFixture(t, replies = []) {
  const calls = [];
  const router = new Router({
    getState: () => ({ providers: [provider] }),
    fetchUpstream: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body, headers: init.headers });
      return upstreamReply(body.model, replies[calls.length - 1]);
    },
  });
  await router.start(0);
  t.after(() => router.stop());
  const post = (protocol, overrides = {}, beta) => fetch(`http://127.0.0.1:${router.port}/clients/claude/models/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': router.clientToken, 'content-type': 'application/json',
      ...(beta ? { 'anthropic-beta': beta } : {}) },
    body: JSON.stringify({ model: codexModelId(provider.id, protocol), max_tokens: 128,
      messages: [prompt], tools, ...overrides }),
  });
  return { calls, post };
}

const toolNames = body => body.tools.map(tool => tool.function?.name ?? tool.name);

test('Claude discovers deferred tools through Chat and Responses routes', async t => {
  for (const protocol of ['openai-chat', 'openai-responses']) await t.test(protocol, async t => {
    const { calls, post } = await startFixture(t, [search, read]);
    const first = await post(protocol, { stream: true });
    const stream = await first.text();
    assert.equal(first.status, 200, stream);
    const events = [...stream.matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]));
    const start = events.find(event => event.type === 'content_block_start');
    const args = events.filter(event => event.type === 'content_block_delta').map(event => event.delta.partial_json).join('');
    assert.deepEqual({ ...start.content_block, input: JSON.parse(args) }, search);
    assert.equal(events.find(event => event.type === 'message_delta').delta.stop_reason, 'tool_use');
    assert.deepEqual(toolNames(calls[0].body), [searchTool.name, local.name]);

    const discovery = [prompt, { role: 'assistant', content: [search] },
      { role: 'user', content: [{ type: 'text', text: 'Fixture hook.' }, searchResult] }];
    const second = await post(protocol, { messages: discovery });
    assert.equal(second.status, 200, await second.clone().text());
    assert.deepEqual((await second.json()).content, [read]);
    const request = calls[1].body;
    assert.deepEqual(toolNames(request), [searchTool.name, local.name, peek.name]);
    if (protocol === 'openai-chat') {
      const [, call, result, hook] = request.messages;
      assert.deepEqual(call.tool_calls, [{ type: 'function', id: search.id,
        function: { name: search.name, arguments: JSON.stringify(search.input) } }]);
      assert.deepEqual(result, { role: 'tool', tool_call_id: search.id,
        content: `Found fixture tool.\n${JSON.stringify({ tools: [peek.name] })}` });
      assert.deepEqual(hook, { role: 'user', content: 'Fixture hook.' });
    } else {
      assert.deepEqual(request.input.slice(1), [
        { type: 'function_call', call_id: search.id, name: search.name, arguments: JSON.stringify(search.input) },
        { type: 'function_call_output', call_id: search.id,
          output: `Found fixture tool.\n${JSON.stringify({ tools: [peek.name] })}` },
        { role: 'user', content: 'Fixture hook.' },
      ]);
    }

    const final = await post(protocol, { messages: [...discovery, { role: 'assistant', content: [read] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: read.id, content: 'jade' }] }] });
    assert.equal(final.status, 200, await final.clone().text());
    assert.deepEqual((await final.json()).content, [{ type: 'text', text: marker }]);
    const last = calls[2].body;
    assert.deepEqual(toolNames(last), [searchTool.name, local.name, peek.name]);
    assert.deepEqual(last.messages?.at(-1) ?? last.input.at(-1), protocol === 'openai-chat'
      ? { role: 'tool', tool_call_id: read.id, content: 'jade' }
      : { type: 'function_call_output', call_id: read.id, output: 'jade' });
  });
});

test('Claude reasoning survives tool call and result history across converted protocols', async t => {
  const reasoning = 'I should inspect the file before answering.';
  const assistantCall = { ...read, reasoning };
  const history = [prompt, { role: 'assistant', content: [
    { type: 'thinking', thinking: reasoning }, read,
  ] }, { role: 'user', content: [
    { type: 'tool_result', tool_use_id: read.id, content: 'fixture file contents' },
  ] }];

  for (const protocol of ['openai-chat', 'openai-responses']) await t.test(protocol, async t => {
    const { calls, post } = await startFixture(t, [assistantCall]);
    const first = await post(protocol, { stream: protocol === 'openai-responses' });
    assert.equal(first.status, 200, await first.clone().text());
    if (protocol === 'openai-chat') {
      const message = await first.json();
      assert.deepEqual(message.content[0], { type: 'thinking', thinking: reasoning });
      assert.equal(message.content.find(block => block.type === 'tool_use')?.id, read.id);
    } else {
      const events = [...(await first.text()).matchAll(/^data: (.+)$/gm)].map(match => JSON.parse(match[1]));
      const thinkingStart = events.find(event => event.type === 'content_block_start' && event.content_block.type === 'thinking');
      const thinkingText = events.filter(event => event.type === 'content_block_delta' && event.delta.type === 'thinking_delta')
        .map(event => event.delta.thinking).join('');
      assert.ok(thinkingStart);
      assert.equal(thinkingText, reasoning);
    }

    const second = await post(protocol, { messages: history });
    assert.equal(second.status, 200, await second.clone().text());
    assert.deepEqual((await second.json()).content, [{ type: 'text', text: marker }]);
    const request = calls[1].body;
    if (protocol === 'openai-chat') {
      const assistant = request.messages.find(message => message.role === 'assistant');
      assert.equal(assistant.reasoning_content, reasoning);
      assert.deepEqual(assistant.tool_calls, [{ type: 'function', id: read.id,
        function: { name: read.name, arguments: JSON.stringify(read.input) } }]);
      assert.deepEqual(request.messages.find(message => message.role === 'tool'), {
        role: 'tool', tool_call_id: read.id, content: 'fixture file contents',
      });
    } else {
      assert.deepEqual(request.input.slice(-3), [
        { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: reasoning }] },
        { type: 'function_call', call_id: read.id, name: read.name, arguments: JSON.stringify(read.input) },
        { type: 'function_call_output', call_id: read.id, output: 'fixture file contents' },
      ]);
    }
  });
});

test('Claude discovery respects tool exposure and preserves native Messages requests', async t => {
  const { calls, post } = await startFixture(t);
  const eager = await post('openai-chat', { tools: [local, peek, unused] });
  assert.equal(eager.status, 200, await eager.text());
  assert.deepEqual(toolNames(calls[0].body), [local.name, peek.name, unused.name]);

  const forced = await post('openai-chat', { tool_choice: { type: 'tool', name: peek.name } });
  assert.equal(forced.status, 200, await forced.text());
  assert.deepEqual(toolNames(calls[1].body), [searchTool.name, local.name, peek.name]);
  assert.deepEqual(calls[1].body.tool_choice, { type: 'function', function: { name: peek.name } });

  const messages = [prompt, { role: 'assistant', content: [search] }, { role: 'user', content: [searchResult] }];
  const native = await post('anthropic', { messages }, 'fixture-tool-search-beta');
  assert.equal(native.status, 200, await native.text());
  assert.equal(calls[2].url, 'https://claude-discovery.invalid/v1/messages');
  assert.equal(calls[2].headers['anthropic-beta'], 'fixture-tool-search-beta');
  assert.deepEqual(calls[2].body.messages, messages);
  assert.deepEqual(calls[2].body.tools, tools);

  const unrelatedRef = await post('openai-chat', { messages: [prompt,
    { role: 'assistant', content: [{ ...search, name: local.name }] },
    { role: 'user', content: [searchResult] },
  ] });
  assert.equal(unrelatedRef.status, 400);
  assert.match((await unrelatedRef.json()).error.message, /tool_reference/);
  const hosted = await post('openai-chat', { tools: [{ type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' }] });
  assert.equal(hosted.status, 400);
  assert.match((await hosted.json()).error.message, /服务端工具/);
  assert.equal(calls.length, 3);
});
