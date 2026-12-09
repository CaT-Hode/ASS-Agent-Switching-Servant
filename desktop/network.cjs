const { execFile } = require('node:child_process');
const path = require('node:path');
const { isLoopbackHost } = require('../core/loopback.cjs');
let direct;
const agents = new Map();
const systemRoutes = new Map();
const systemLookup = `$ErrorActionPreference='Stop'
$destination=[Uri]$env:ASS_PROXY_DESTINATION
$proxy=[Net.WebRequest]::GetSystemWebProxy().GetProxy($destination)
if ($proxy -ne $destination) { [Console]::Write($proxy.AbsoluteUri) }`;
const lookupArgs = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(systemLookup, 'utf16le').toString('base64')];
let resolveNativeProxy;

function systemProxy(origin) {
  const now = Date.now();
  const cached = systemRoutes.get(origin);
  if (cached && cached.until > now) return cached.value;
  const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const value = Promise.resolve(resolveNativeProxy?.(origin)).catch(() => null).then(native => {
    if (typeof native === 'string') return native;
    return new Promise((resolve, reject) => execFile(executable, lookupArgs, {
      windowsHide: true, timeout: 8000, env: { ...process.env, ASS_PROXY_DESTINATION: origin },
    }, (error, stdout) => error ? reject(Error('读取 Windows 系统代理失败')) : resolve(stdout.trim())));
  });
  if (systemRoutes.size >= 128) {
    const oldest = systemRoutes.keys().next().value;
    systemRoutes.delete(oldest);
  }
  systemRoutes.set(origin, { until: now + 60000, value });
  value.catch(() => {
    if (systemRoutes.get(origin)?.value === value) systemRoutes.delete(origin);
  });
  return value;
}

function proxy(uri) {
  if (!uri) return direct ??= new (require('undici').Agent)();
  if (!agents.has(uri)) agents.set(uri, new (require('undici').ProxyAgent)(uri));
  return agents.get(uri);
}

function fromPartition() {
  let mode = 'system';
  let dispatcher;
  return {
    setProxy(options) {
      mode = options.mode;
      if (mode === 'fixed_servers') dispatcher = proxy(options.proxyRules);
      else dispatcher = undefined;
    },
    async fetch(input, options) {
      const url = new URL(input);
      const route = dispatcher || (mode === 'direct' || isLoopbackHost(url.hostname)
        ? proxy('') : proxy(await systemProxy(url.origin)));
      return fetch(input, { ...options, dispatcher: route });
    },
  };
}

module.exports = { fromPartition, setNativeProxyResolver: resolver => { resolveNativeProxy = resolver; } };
