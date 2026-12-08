import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const executable = path.join(root, 'desktop-rust', 'target', 'release', 'ASS.exe');
const child = spawn(executable, process.argv.slice(2), {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ASS_BACKEND_ENTRY: path.join(root, 'desktop', 'backend.cjs') },
});
child.on('error', error => {
  console.error('Run npm run build and npm run build:native first.', error.message);
  process.exitCode = 1;
});
child.on('exit', code => { process.exitCode = code ?? 1; });
