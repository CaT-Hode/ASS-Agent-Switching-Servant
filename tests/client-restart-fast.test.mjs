import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ClientRestart } = require('../core/client-restart.cjs');
const { ClientProcesses } = require('../core/client-processes.cjs');

test('ClientRestart reuses discovered apps via fast processes() path and tolerates unreadable/recycled children', async () => {
  const codexExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\Codex.exe';
  const childExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\CodexHelper.exe';
  const createdRoot = '2026-12-18T10:00:00.0000000Z';
  const createdChild = '2026-12-18T10:00:02.0000000Z';
  const createdOlder = '2026-12-18T09:50:00.0000000Z';

  let inventoryCalls = 0;
  let processCalls = 0;
  let phase = 'running';
  const apps = [{ id: 'codex', name: 'Codex 桌面端', exe: codexExe, aumid: 'OpenAI.Codex_123!App' }];
  const rowsForPhase = () => {
    if (phase === 'running') {
      return [
        { pid: 1000, parentPid: 500, exe: codexExe, created: createdRoot },
        { pid: 1001, parentPid: 1000, exe: childExe, created: createdChild },
        // Restricted sandbox helper with empty exe path: must be skipped, not crash capture.
        { pid: 1002, parentPid: 1000, exe: '', created: createdChild },
        // Unrelated older process whose parentPid happened to collide: must be skipped.
        { pid: 1003, parentPid: 1000, exe: childExe, created: createdOlder },
      ];
    }
    if (phase === 'stopped') return [];
    return [{ pid: 2000, parentPid: 500, exe: codexExe, created: '2026-12-18T10:01:00.0000000Z' }];
  };

  const adapter = {
    async inventory() {
      inventoryCalls++;
      return { apps, rows: rowsForPhase() };
    },
    async processes() {
      processCalls++;
      return { rows: rowsForPhase() };
    },
    async stop(targets) {
      assert.deepEqual(targets.map((t) => t.pid), [1000, 1001]);
      phase = 'stopped';
      return { stopped: true };
    },
    async launch() {
      phase = 'relaunched';
      return { launched: true };
    },
  };

  const restarter = new ClientRestart({
    adapter,
    ownerPid: 99999,
    fileInfo: () => [1234, 5678],
    wait: async () => {},
  });

  const plan = await restarter.preview(['codex']);
  assert.equal(plan.available, true);
  assert.equal(inventoryCalls, 1);
  assert.equal(processCalls, 0);

  const fresh = await restarter.validate(plan);
  assert.equal(inventoryCalls, 1, 'validate should use fast processes(), not re-run Get-AppxPackage inventory');
  assert.equal(processCalls, 1);

  await restarter.stop(plan, { fresh });
  assert.equal(inventoryCalls, 1, 'stop with pre-validated fresh should not re-run inventory or validate');
  // 1 process call for assertStopped inside stop()
  assert.equal(processCalls, 2);

  const launched = await restarter.launch(plan);
  assert.equal(launched.ok, true);
  assert.equal(inventoryCalls, 1, 'launch polling should use fast processes()');
  // Skips redundant assertStopped right after stop(), so only 1 poll to detect relaunched root!
  assert.equal(processCalls, 3);
});

test('ClientRestart still refuses when ownerPid appears in child tree', async () => {
  const codexExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\Codex.exe';
  const restarter = new ClientRestart({
    adapter: {
      async inventory() {
        return {
          apps: [{ id: 'codex', name: 'Codex 桌面端', exe: codexExe, aumid: 'OpenAI.Codex_123!App' }],
          rows: [
            { pid: 1000, parentPid: 500, exe: codexExe, created: '2026-12-18T10:00:00.0000000Z' },
            { pid: 4242, parentPid: 1000, exe: '', created: '2026-12-18T10:00:01.0000000Z' },
          ],
        };
      },
    },
    ownerPid: 4242,
    fileInfo: () => [1, 2],
  });

  const plan = await restarter.preview(['codex']);
  assert.equal(plan.available, false);
});

test('ClientProcesses.refresh skips adapter.inspect when there are no tracked sessions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-proc-test-'));
  let inspectCalls = 0;
  try {
    const procs = new ClientProcesses({
      dataDir: tmpDir,
      adapter: {
        async inspect() {
          inspectCalls++;
          return [];
        },
      },
    });
    const snap = await procs.refresh();
    assert.equal(inspectCalls, 0);
    assert.deepEqual(snap.sessions, []);
    assert.equal(snap.error, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
