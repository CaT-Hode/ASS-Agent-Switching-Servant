import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NativeConfig, compose, providerId } = require('../core/native-config.cjs');
const { Router } = require('../core/router.cjs');
const { WslSync, windowsSources } = require('../core/wsl-sync.cjs');
const { Connections } = require('../core/connections.cjs');
const { modelRef } = require('../core/client-policy.cjs');

const routeToken = 'a'.repeat(64);
const model = (name, wireApi) => ({ model: name, displayName: name, enabled: true, wireApi,
  supportsImages: false, contextWindow: 100000, maxOutputTokens: 4096, efforts: ['low', 'high'], defaultEffort: 'high' });
const provider = { id: 'fixture', name: 'Fixture', enabled: true, baseUrl: 'https://provider.example/v1',
  apiKey: 'fixture-upstream-key', network: 'system', models: [
    model('vendor/team/responses-model', 'openai-responses'),
    model('chat-model', 'openai-chat'),
    model('claude-model', 'anthropic'),
  ] };
const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value),
  decryptString: value => value.toString(),
};

function manager(home) {
  return {
    nativeHome: home,
    nativeEnv: {},
    nativeLocations: () => [path.join(home, '.pi', 'agent')],
    options: { port: 41000 },
    state: { credentialHomes: {}, injections: {}, nativeProfileTargets: {} },
    getState: () => ({ providers: [provider] }),
  };
}

test('Pi native model providers use protocol-correct ASS routes and one persistent local token', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-pi-router-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const nativeManager = manager(home);
  const direct = compose('pi', nativeManager, undefined, undefined, routeToken);
  const providerFields = direct.fields.filter(field => field.path[0] === 'providers');
  const models = Object.fromEntries(providerFields.map(field => [field.value.api, field.value]));
  assert.equal(models['openai-responses'].baseUrl,
    'http://localhost:41000/clients/pi/harness/fixture/v1');
  assert.equal(models['openai-completions'].baseUrl,
    'http://localhost:41000/clients/pi/harness/fixture/v1');
  assert.equal(models['anthropic-messages'].baseUrl,
    'http://localhost:41000/clients/pi/harness/fixture');
  assert.deepEqual(models['openai-responses'].models.map(row => row.id), ['vendor/team/responses-model']);
  assert.deepEqual(models['openai-completions'].models.map(row => row.id), ['chat-model']);
  assert.deepEqual(models['anthropic-messages'].models.map(row => row.id), ['claude-model']);
  for (const field of direct.fields.filter(field => field.file.endsWith('auth.json'))) {
    assert.equal(field.value.type, 'api_key');
    assert.equal(field.value.key, routeToken);
    assert.equal(field.assPiRouterToken, true);
  }

  const native = new NativeConfig(home, crypto, nativeManager);
  native.sync('pi');
  const persistedToken = native.piRouteToken();
  assert.match(persistedToken, /^[a-f0-9]{64}$/);
  assert.notEqual(persistedToken, provider.apiKey);
  const persistedAuth = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'auth.json'), 'utf8'));
  assert.ok(Object.values(persistedAuth).some(row => row.key === persistedToken));
  const reopened = new NativeConfig(home, crypto, nativeManager);
  assert.equal(reopened.piRouteToken(), persistedToken);
  const configured = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8'));
  assert.equal(configured.providers[providerId(provider, 'openai-chat')].baseUrl,
    'http://localhost:41000/clients/pi/harness/fixture/v1');
  const connectionState = Object.create(Connections.prototype);
  Object.assign(connectionState, { nativeConfig: { isDirect: () => true }, injections: { entries: [] },
    processes: { snapshot: () => ({ sessions: [] }) } });
  assert.equal(connectionState.needsRouter('pi'), true);

  const chatProvider = providerId(provider, 'openai-chat');
  const externallyChanged = { ...configured, providers: { ...configured.providers,
    [chatProvider]: { ...configured.providers[chatProvider], baseUrl: 'https://user-change.example/v1' } } };
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), JSON.stringify(externallyChanged));
  assert.throws(() => reopened.syncPiRouter(), /外部修改/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'models.json'), 'utf8'))
    .providers[chatProvider].baseUrl, 'https://user-change.example/v1');
});

test('Pi gateway requests use ASS routing and appear in the shared request monitor', async t => {
  const records = [], upstreamCalls = [];
  const stream = events => new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
  const router = new Router({
    getState: () => ({ providers: [provider], piLocalToken: routeToken }),
    allowClient: client => client === 'pi',
    log: record => records.push(record),
    fetchUpstream: async (url, init) => {
      upstreamCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.endsWith('/messages')) return stream([
        { type: 'message_start', message: { usage: { input_tokens: 2 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_stop' },
      ]);
      if (url.endsWith('/responses')) return stream([
        { type: 'response.output_text.delta', delta: 'ok', output_index: 0, content_index: 0 },
        { type: 'response.completed', response: { id: 'response_fixture', status: 'completed',
          usage: { input_tokens: 2, output_tokens: 1 }, output: [] } },
      ]);
      return Response.json({ id: 'chat_fixture', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
    },
  });
  await router.start(0);
  t.after(() => router.stop());
  const response = await fetch(`http://127.0.0.1:${router.port}/clients/pi/harness/fixture/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + routeToken, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chat-model', messages: [{ role: 'user', content: 'hello' }], stream: false }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'ok');
  assert.equal(upstreamCalls[0].url, 'https://provider.example/v1/chat/completions');
  assert.equal(upstreamCalls[0].headers.authorization, 'Bearer ' + provider.apiKey);
  assert.equal(upstreamCalls[0].body.model, 'chat-model');
  assert.equal(records.length, 1);
  assert.equal(records[0].client, 'pi');
  assert.equal(records[0].protocol, 'openai-chat');
  assert.equal(records[0].model, 'chat-model');
  assert.equal(records[0].usage.inputTokens, 3);
  assert.equal(records[0].usage.outputTokens, 1);

  const base = `http://127.0.0.1:${router.port}/clients/pi/harness/fixture/v1`;
  const responseStream = await fetch(base + '/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + routeToken, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'vendor/team/responses-model', input: 'hello', stream: true }) });
  assert.equal(responseStream.status, 200);
  assert.match(await responseStream.text(), /response\.completed/);
  const messagesStream = await fetch(base + '/messages', { method: 'POST',
    headers: { 'x-api-key': routeToken, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-model', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }], stream: true }) });
  assert.equal(messagesStream.status, 200);
  assert.match(await messagesStream.text(), /message_stop/);
  assert.deepEqual(upstreamCalls.map(call => call.url), [
    'https://provider.example/v1/chat/completions',
    'https://provider.example/v1/responses',
    'https://provider.example/v1/messages',
  ]);
  assert.deepEqual(records.map(record => record.client), ['pi', 'pi', 'pi']);
  assert.equal(records[1].protocol, 'openai-responses');
  assert.equal(records[2].protocol, 'anthropic');
});

test('Pi native default uses the complete model ID and withdrawing it restores prior settings', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-pi-default-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const modelId = provider.models[0].model;
  const id = providerId(provider, provider.models[0].wireApi);
  const thinkingKey = id + '/' + modelId;
  const nativeManager = manager(home);
  const dir = nativeManager.nativeLocations()[0], settingsFile = path.join(dir, 'settings.json');
  const baseline = { defaultProvider: 'existing', defaultModel: 'original', defaultThinkingLevel: 'medium',
    modelThinkingLevels: { [thinkingKey]: 'low', 'other/model': 'minimal' }, theme: 'light' };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(baseline));
  const settings = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  nativeManager.state.injections.pi = { defaultModel: modelRef(provider.id, modelId) };
  const native = new NativeConfig(home, crypto, nativeManager);
  native.sync('pi');
  assert.deepEqual(settings(), { ...baseline, defaultProvider: id, defaultModel: modelId, defaultThinkingLevel: 'high',
    modelThinkingLevels: { ...baseline.modelThinkingLevels, [thinkingKey]: 'high' } });

  const next = provider.models[2];
  nativeManager.state.injections.pi.defaultModel = modelRef(provider.id, next.model);
  native.sync('pi');
  assert.equal(settings().defaultProvider, providerId(provider, next.wireApi));
  assert.equal(settings().defaultModel, next.model);
  assert.equal(settings().modelThinkingLevels[thinkingKey], 'low');

  nativeManager.state.injections.pi.defaultModel = null;
  native.sync('pi');
  assert.deepEqual(settings(), baseline);
});

test('Pi WSL sync projects the Windows default and bridges the same providers and credential', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-pi-wsl-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const modelId = provider.models[0].model, id = providerId(provider, provider.models[0].wireApi);
  const nativeManager = manager(path.join(dataDir, 'windows'));
  nativeManager.state.injections.pi = { defaultModel: modelRef(provider.id, modelId) };
  const nativeConfig = new NativeConfig(dataDir, crypto, nativeManager);
  nativeConfig.sync('pi');
  const dir = '/home/test/.pi/agent', modelsFile = dir + '/models.json', authFile = dir + '/auth.json',
    settingsFile = dir + '/settings.json';
  const info = { binaries: { pi: '/home/test/.local/bin/pi' }, dirs: { pi: dir } };
  const modelsBaseline = { providers: { user: { baseUrl: 'https://user.example/v1' } }, custom: true };
  const authBaseline = { user: { type: 'api_key', key: 'user-local-key' } };
  const settingsBaseline = { defaultProvider: 'linux-native', defaultModel: 'linux/original',
    defaultThinkingLevel: 'low', theme: 'dark' };
  const files = { [modelsFile]: JSON.stringify(modelsBaseline), [authFile]: JSON.stringify(authBaseline),
    [settingsFile]: JSON.stringify(settingsBaseline) };
  const sources = () => windowsSources({ nativeConfig, connections: { enabled: { pi: true } } });
  const run = async (_, input) => {
    if (input.action === 'inspect') return info;
    if (input.action === 'read') return Object.fromEntries(input.files.map(file => [file, files[file] ?? null]));
    for (const row of input.files) files[row.file] = row.after;
    return {};
  };
  let routerStarted = 0, bridgedPort = 0;
  const sync = new WslSync({ dataDir, crypto, run, port: 41000, sources,
    startRouter: async () => { routerStarted++; } });
  sync.state.distro = 'Ubuntu';
  sync.bridge = async port => { bridgedPort = port; return 'http://localhost:41001'; };
  await sync.sync(['pi']);
  assert.equal(routerStarted, 1);
  assert.equal(bridgedPort, 41000);
  assert.equal(JSON.parse(files[modelsFile]).providers[id].baseUrl,
    'http://localhost:41001/clients/pi/harness/fixture/v1');
  assert.equal(JSON.parse(files[authFile])[id].key, nativeConfig.piRouteToken());
  assert.deepEqual(JSON.parse(files[settingsFile]), { ...settingsBaseline, defaultProvider: id, defaultModel: modelId,
    defaultThinkingLevel: 'high', modelThinkingLevels: { [id + '/' + modelId]: 'high' } });
  assert.equal(sync.status.pi.route, 'ASS Windows 转接');

  await sync.configure('pi', { enabled: false });
  assert.deepEqual(JSON.parse(files[modelsFile]), modelsBaseline);
  assert.deepEqual(JSON.parse(files[authFile]), authBaseline);
  assert.deepEqual(JSON.parse(files[settingsFile]), settingsBaseline);
});

test('Pi overview reconciles archived and recent requests with late session files and daily history', async t => {
  const { RequestHistory } = require('../core/request-history.cjs');
  const { scan } = require('../core/usage-readers.cjs');
  const { retainObservations, saveUsageLedger, loadUsageLedger } = require('../core/usage-ledger.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-pi-usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const history = new RequestHistory(home);
  const time = new Date().toISOString(), model = 'deepseek/deepseek-flash';
  const row = { client: 'pi', source: 'MICO', model, time, ok: true,
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, reasoningTokens: 4 } };
  history.append(row);
  for (let i = 0; i < 198; i++) history.append({ ...row, client: 'codex' });
  history.append({ ...row, operation: 'count_tokens' });
  history.append(row);
  const requestUsage = history.usageSnapshot();
  history.close();
  const restored = new RequestHistory(home);
  assert.deepEqual(restored.usageSnapshot(), requestUsage);
  restored.close();
  const options = { requestUsage, home, dataDir: home, env: {}, codexDir: path.join(home, '.codex') };
  let records;
  const read = async retained => (await scan(options, {}, {}, value => { records = value; }, retained)).snapshot;
  const first = await read();
  const pi = first.rows.filter(r => r.client === 'pi');
  assert.equal(pi.length, 1);
  assert.equal(pi[0].model, model);
  assert.deepEqual([pi[0].calls, pi[0].input, pi[0].output, pi[0].cacheRead, pi[0].reasoning], [2, 200, 20, 160, 8]);
  saveUsageLedger(home, first, records, new Set());
  const retained = retainObservations(loadUsageLedger(home, first));
  const sessions = path.join(home, '.pi', 'agent', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const message = (id, provider) => JSON.stringify({ type: 'message', id, timestamp: time,
    message: { role: 'assistant', model, provider, usage: { input: 20, cacheRead: 80, output: 10 } } });
  fs.writeFileSync(path.join(sessions, 'pi.jsonl'), [message('one', providerId(provider, 'openai-chat')),
    message('two', 'direct')].join('\n'));
  const rows = (await read(retained)).rows.filter(r => r.client === 'pi');
  assert.equal(rows.reduce((n, r) => n + r.calls, 0), 3);
  assert.equal(rows.reduce((n, r) => n + r.input, 0), 300);
  assert.equal(rows.find(r => r.provider === 'ASS').input, 100);
});
