const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { makeContext, validatePackage } = require('./local-release.cjs');

const ctx = makeContext();
const metadata = validatePackage(ctx, ctx.targetPackage);
if (metadata.runtime !== 'rust-webview') throw Error('Expected the Tauri/WebView2 desktop build');
const resources = path.join(ctx.targetPackage, 'resources');
const manifestFile = path.join(resources, 'ass-package.json');
const manifestBytes = fs.readFileSync(manifestFile);
const manifest = JSON.parse(manifestBytes);
const shipped = fs.readdirSync(ctx.targetPackage, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => path.relative(ctx.targetPackage, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  .filter(file => file !== 'resources/ass-package.json')
  .sort();
if (JSON.stringify(shipped) !== JSON.stringify(Object.keys(manifest.files).sort())) throw Error('Unlisted runtime files');

const forbidden = /(?:^|\/)(?:app\.asar|tests?|qa|fixtures?|node_modules\/electron|LICENSES\.chromium\.html|configLibrary|conversation-library|project-conversations|auth\.json|settings\.json|preferences\.json|[^/]+\.enc\.json|\.env(?:\..*)?)$|\.ass-session$/i;
if (shipped.some(file => forbidden.test(file))) throw Error('Forbidden packaged files');
const main = fs.readFileSync(path.join(resources, 'desktop/main.cjs'), 'utf8');
if (/ASS_TEST_|global\.assTest|--qa/.test(main)) throw Error('Packaged QA controls found');
const exe = fs.readFileSync(path.join(ctx.targetPackage, 'ASS.exe'));
if (!/webview2/i.test(exe.toString('latin1'))) throw Error('Packaged executable does not contain the WebView2 host');
const load = createRequire(path.join(resources, 'package.json'));
if (load('@iarna/toml').parse('value = 7').value !== 7
    || load('yaml').parse('value: 7').value !== 7
    || load('jsonc-parser').parse('{/*comment*/"value":7}').value !== 7
    || typeof load('undici').ProxyAgent !== 'function') throw Error('Packaged backend dependency check failed');
const token = /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{35,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
for (const dir of ['core', 'desktop', 'src', 'frontend-rust/src', 'desktop-rust/src']) {
  for (const entry of fs.readdirSync(path.join(ctx.root, dir), { withFileTypes: true })) {
    if (entry.isFile() && token.test(fs.readFileSync(path.join(ctx.root, dir, entry.name), 'utf8')))
      throw Error('Unexpected token-shaped source content in ' + path.join(dir, entry.name));
  }
}
console.log(JSON.stringify({ version: ctx.version, runtime: metadata.runtime, identicalRuntimeFiles: shipped.length,
  forbiddenPackagedFiles: 0, tokenShapedSourceFiles: 0,
  manifestSha256: createHash('sha256').update(manifestBytes).digest('hex') }));
