const { CLIENTS } = require('./client-registry.cjs');

const LOOPBACK = ['localhost', '127.0.0.1', '::1'];

function isLoopbackHost(hostname) {
  return LOOPBACK.includes(hostname) || hostname === '[::1]';
}

function loopbackOrigin(port) {
  return `http://localhost:${port}`;
}

function clientBaseUrl(client, port) {
  const route = Object.hasOwn(CLIENTS, client) && CLIENTS[client].route;
  if (!route) throw Error('此客户端不使用 ASS 本机网关');
  return `${loopbackOrigin(port)}/clients/${route}`;
}

function withLoopbackBypass(environment) {
  const env = { ...environment };
  // Preserve precedence and existing entries. Windows environment names are
  // case-insensitive, so do not create a second differently-cased entry there.
  const names = process.platform === 'win32'
    ? Object.keys(env).filter(name => /^no_proxy$/i.test(name))
    : ['NO_PROXY', 'no_proxy'];
  if (!names.length) names.push('NO_PROXY');
  for (const name of names) {
    const current = String(env[name] ?? env.NO_PROXY ?? env.no_proxy ?? '').trim();
    const entries = new Set(current.toLowerCase().split(',').map(entry => entry.trim()));
    if (!entries.has('*'))
      env[name] = [current, ...LOOPBACK.filter(host => !entries.has(host))].filter(Boolean).join(',');
  }
  return env;
}

module.exports = { clientBaseUrl, isLoopbackHost, loopbackOrigin, withLoopbackBypass };
