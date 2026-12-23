import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../frontend-rust/', import.meta.url));
const target = 'wasm32-unknown-unknown';
const toolVersion = /^wasm-bindgen = "=(.+)"$/m.exec(readFileSync(path.join(root, 'Cargo.toml'), 'utf8'))[1];
const bindgen = spawnSync('wasm-bindgen', ['--version'], { encoding: 'utf8', windowsHide: true });
if (bindgen.status !== 0 || bindgen.stdout.trim() !== `wasm-bindgen ${toolVersion}`) {
  console.error(`Run cargo install wasm-bindgen-cli --version ${toolVersion} --locked and rustup target add ${target}.`);
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run('cargo', ['build', '--locked', '--release', '--target', target, '--target-dir', 'target']);
run('wasm-bindgen', ['--target', 'web', '--no-typescript', '--out-dir', '.generated',
  path.join('target', target, 'release', 'ass_frontend.wasm')]);

// Exercise the shipped adapter and binary together. Empty tables cannot detect
// a disagreement about the number of statistics per request.
const wasm = await import('../frontend-rust/.generated/ass_frontend.js');
wasm.initSync({ module: readFileSync(path.join(root, '.generated', 'ass_frontend_bg.wasm')) });
const { prepareMonitorRows, rustMonitorView, summarizeRequests } = await import('../src/request-monitor-view.mjs');
const now = Date.now();
const row = { time: new Date(now).toISOString(), client: 'pi', model: 'fixture', ok: true,
  usage: { inputTokens: 101, outputTokens: 25, reasoningTokens: 7, cacheReadTokens: 81 },
  visibleMs: 2000, visibleTokens: 18, tps: 9, tpsEstimated: true };
const archived = { time: row.time, model: row.model, client: row.client, stats: summarizeRequests([row]).total };
const details = prepareMonitorRows(wasm, [row]);
const archive = prepareMonitorRows(wasm, [archived]);
try {
  const options = { provider: 'all', client: 'all', status: 'all', range: 'day' };
  const result = rustMonitorView(wasm, details, archive, [row], options, 'model', now);
  const { deepStrictEqual } = await import('node:assert/strict');
  deepStrictEqual(result?.summary.total, summarizeRequests([row, archived]).total, 'Request monitor WASM and JS statistics must agree');
} finally {
  details?.free();
  archive?.free();
}
