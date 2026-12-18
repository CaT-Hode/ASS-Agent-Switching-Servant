import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sseMessages } = require('../core/adapters.cjs');
const { SseMonitor } = require('../core/sse-monitor.cjs');

const identity = { id: 'fc_1', call_id: 'call_1', name: 'exec_command' };
const added = { type: 'response.output_item.added', output_index: 0,
  item: { ...identity, type: 'function_call', arguments: '' } };
const argumentDelta = { type: 'response.function_call_arguments.delta', item_id: identity.id,
  output_index: 0, delta: '{"cmd":"Get-Location"}' };
const done = { type: 'response.output_item.done', output_index: 0,
  item: { id: identity.id, type: 'function_call', call_id: '', name: '', arguments: '' } };
const completed = { type: 'response.completed', response: { status: 'completed', output: [
  { id: identity.id, type: 'function_call', call_id: '', name: '', arguments: '' },
] } };

function encode(event, id) {
  return `${id ? `id: ${id}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function responseStream(events) {
  const text = events.map((event, index) => encode(event, `evt-${index}`)).join('');
  return new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(text)); controller.close(); } });
}

function parseFrames(text) {
  return text.trim().split(/\n\n/).map(frame => {
    const data = frame.split('\n').find(line => line.startsWith('data: '));
    return { frame, event: JSON.parse(data.slice(6)) };
  });
}

test('Responses tool identity and streamed arguments survive blank done and completed snapshots', async () => {
  const events = [];
  for await (const event of sseMessages(responseStream([added, argumentDelta, done, completed]))) events.push(event);

  const doneEvent = events.find(event => event.type === 'response.output_item.done');
  const terminal = events.find(event => event.type === 'response.completed');
  for (const item of [doneEvent.item, terminal.response.output[0]]) {
    assert.equal(item.id, identity.id);
    assert.equal(item.call_id, identity.call_id);
    assert.equal(item.name, identity.name);
    assert.equal(item.arguments, argumentDelta.delta);
  }
});

test('SSE monitor restores function metadata while retaining frame event IDs', () => {
  const monitor = new SseMonitor(undefined, true);
  const text = [added, argumentDelta, done, completed].map((event, index) => encode(event, `evt-${index}`)).join('');
  const frames = monitor.feed(Buffer.from(text)).join('');
  const parsed = parseFrames(frames);
  const doneFrame = parsed.find(({ event }) => event.type === 'response.output_item.done');
  const terminal = parsed.find(({ event }) => event.type === 'response.completed');

  assert.match(doneFrame.frame, /id: evt-2/);
  assert.equal(doneFrame.event.item.call_id, identity.call_id);
  assert.equal(doneFrame.event.item.name, identity.name);
  assert.equal(terminal.event.response.output[0].call_id, identity.call_id);
  assert.equal(terminal.event.response.output[0].name, identity.name);
  assert.equal(terminal.event.response.output[0].arguments, argumentDelta.delta);
});
