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
