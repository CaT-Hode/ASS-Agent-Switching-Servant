import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { RequestHistory } = require('../core/request-history.cjs');
const { CLIENTS, scan } = require('../core/usage-readers.cjs');
const { retainObservations, saveUsageLedger, loadUsageLedger } = require('../core/usage-ledger.cjs');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-shared-usage-'));
  const history = new RequestHistory(home);
  t.after(() => { history.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const now = new Date(2026, 11, 22, 17).getTime();
  const options = { now, dataDir: home, home, env: {}, codexDir: path.join(home, '.codex') };
  const request = { model: 'vendor/full/flash', time: new Date(now).toISOString(), ok: true,
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 60 } };
  return { home, history, options, request };
}

test('all registered usage clients share monitor totals, excluding native observations and token probes', async t => {
  const { history, options, request } = fixture(t);
  for (const client of CLIENTS) {
    history.append({ ...request, client });
    history.append({ ...request, client, operation: 'count_tokens' });
  }
  history.append({ ...request, client: 'antigravity', observation: 'antigravity-transcript' });
  const { snapshot } = await scan({ ...options, requestUsage: history.usageSnapshot() });
  assert.deepEqual(snapshot.rows.map(r => r.client).sort(), [...CLIENTS].sort());
  for (const row of snapshot.rows) assert.deepEqual([row.input, row.output, row.calls], [100, 10, 1]);
});

test('archived assistant metadata repairs old ledger keys and late native records replace hourly supplements', async t => {
  const { home, history, options, request } = fixture(t);
  const project = path.join(home, 'project'), dir = path.join(project, 'missions', 'worker2');
  fs.mkdirSync(dir, { recursive: true });
  const event = { type: 'assistant', sessionId: 's', timestamp: new Date(options.now - 1000).toISOString(),
    message: { id: 'old', usage: { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 10 } } };
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify(event));
  options.projects = [project];
  let result = {}, ledger, records;
  async function refresh() {
    result = await scan({ ...options, requestUsage: history.usageSnapshot() }, result.cache, result.locations,
      rows => { records = rows; }, retainObservations(ledger));
    saveUsageLedger(home, result.snapshot, records, new Set(), ledger);
    ledger = loadUsageLedger(home, result.snapshot);
    return result.snapshot.rows;
  }
  const old = await refresh();
  assert.equal(old[0].model, '未标注');
  const [original] = records.keys();
  history.append({ ...request, client: 'opencode' });
  await refresh();
  fs.writeFileSync(path.join(project, 'task.json'), JSON.stringify({ harnesses: {
    worker: { harness: 'opencode', model: 'flash', provider: 'ass-test' },
    other: { harness: 'pi', model: 'different' } } }));
  for (let i = 0; i < 2; i++) {
    const rows = await refresh();
    assert.equal(rows.length, 1);
    assert.equal(records.get(original).client, 'opencode');
    assert.deepEqual([rows[0].calls, rows[0].input, rows[0].output, rows[0].model], [1, 100, 10, 'flash']);
    assert.equal(rows[0].sessions.length, 1);
  }
});


test('an older running writer cannot restore the pre-migration ledger', async t => {
  const { home, options, history, request } = fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  history.append({ ...request, client: 'claude' });
  const requestUsage = history.usageSnapshot();
  let records;
  const { snapshot } = await scan({ ...options, requestUsage }, {}, {}, rows => { records = rows; });
  saveUsageLedger(home, snapshot, records, new Set());
  const old = path.join(home, 'usage-daily.sqlite');
  fs.renameSync(path.join(home, 'usage-daily-v2.sqlite'), old);
  const previous = loadUsageLedger(home, snapshot);
  saveUsageLedger(home, snapshot, records, new Set(), previous);
  const db = new DatabaseSync(old);
  db.exec('DELETE FROM usage_days');
  db.close();
  assert.deepEqual(loadUsageLedger(home, snapshot).days, previous.days);
});
