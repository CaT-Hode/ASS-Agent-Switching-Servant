import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import layout from './package-layout.cjs';
import localRelease from './local-release.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { name, version, dependencies } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const release = path.join(root, 'release', 'v' + version);
const output = path.join(release, 'ASS-win32-x64');
if (process.platform !== 'win32' || process.arch !== 'x64' || !process.versions.node.startsWith('24.'))
  throw Error('Packaging needs Windows x64 and Node.js 24');
localRelease.prePackageGuard({ root });

const executable = path.join(root, 'desktop-rust', 'target', 'release', 'ASS.exe');
const [productVersion, fileVersion] = execFileSync('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command',
    '$info = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:ASS_PACKAGE_EXECUTABLE); $info.ProductVersion; $info.FileVersion'],
  { env: { ...process.env, ASS_PACKAGE_EXECUTABLE: executable }, encoding: 'utf8', windowsHide: true })
  .trim().split(/\r?\n/);
if (productVersion !== version || fileVersion !== version)
  throw Error(`ASS.exe reports product version ${productVersion} and file version ${fileVersion}. Rebuild it for ${version} before packaging.`);

fs.mkdirSync(release, { recursive: true });
if (fs.existsSync(output)) throw Error('Package already exists. Use a new version or move the inactive package out of release.');
const stage = fs.mkdtempSync(path.join(release, '.ass-build-'));
const resources = path.join(stage, 'resources');
const glass = path.join(resources, 'desktop-glass');
fs.mkdirSync(glass, { recursive: true });

function copy(source, destination) {
  fs.copyFileSync(path.resolve(root, source), path.join(stage, destination));
}

function copyTree(from, to, allowed = () => true) {
  fs.cpSync(path.join(root, from), path.join(stage, to), {
    recursive: true,
    filter: source => allowed(path.relative(root, source).replaceAll('\\', '/')),
  });
}

try {
  copy(executable, 'ASS.exe');
  copy(process.execPath, 'resources/node.exe');
  copy('assets/ass.ico', 'resources/ass.ico');
  copy('LICENSE', 'LICENSE');
  fs.mkdirSync(path.join(resources, 'notices'), { recursive: true });
  copy('public/clients/NOTICE.txt', 'resources/notices/client-icons.txt');
  copy('public/clients/freehand-LICENSE.txt', 'resources/notices/freehand-LICENSE.txt');
  copy('public/providers/LICENSE.txt', 'resources/notices/provider-icons.txt');
  copy('src/vendor/liquid-glass/LICENSE', 'resources/notices/liquid-glass.txt');
  const nodeLicense = path.join(path.dirname(process.execPath), 'LICENSE');
  if (fs.existsSync(nodeLicense)) copy(nodeLicense, 'resources/NODE-LICENSE');
  for (const file of ['RequestGlassHost.dll', 'DesktopGlass.dll'])
    copy('native/bin/desktop-glass/' + file, 'resources/desktop-glass/' + file);
  copyTree('core', 'resources/core', relative => layout.allowed(relative));
  copyTree('desktop', 'resources/desktop', relative => /^(desktop)(\/[^/]+\.cjs)?$/.test(relative));
  const main = path.join(resources, 'desktop', 'main.cjs');
  fs.writeFileSync(main, layout.productionMain(fs.readFileSync(main, 'utf8')));
  fs.writeFileSync(path.join(resources, 'backend.cjs'), "require('./desktop/backend.cjs');\n");
  const runtimeDependencies = [...layout.runtimeDependencies, 'undici'];
  for (const dependency of runtimeDependencies) {
    const npmPath = 'node_modules/' + dependency;
    fs.mkdirSync(path.dirname(path.join(resources, npmPath)), { recursive: true });
    copyTree(npmPath, 'resources/' + npmPath, relative => dependency === 'undici'
      ? /^node_modules\/undici(?:$|\/(?:LICENSE|package\.json|index\.js|lib(?:\/.*)?))$/.test(relative)
      : layout.allowed(relative));
  }
  fs.writeFileSync(path.join(resources, 'package.json'), JSON.stringify({
    name, version, dependencies: Object.fromEntries(runtimeDependencies.map(key => [key, dependencies[key]])),
  }));

  const files = {};
  for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(stage, file).replaceAll('\\', '/')] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  fs.writeFileSync(path.join(resources, 'ass-package.json'), JSON.stringify({ name, version, type: 'rust-webview', files }));
  fs.renameSync(stage, output);
  console.log(`Packaged ${Object.keys(files).length} files at ${output}`);
} catch (error) {
  // Retain only the staging path printed here for diagnosis.
  console.error('Incomplete package staging directory: ' + stage);
  throw error;
}
