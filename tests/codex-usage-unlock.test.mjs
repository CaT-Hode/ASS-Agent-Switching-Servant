import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isCodexUsageRequest,
  isCodexUsagePushSubscription,
  softenCodexRateLimitHeaders,
  unlockCodexThirdPartyUsage,
} = require('../core/http-passthrough.cjs');
const { Router } = require('../core/router.cjs');
const { launchCodexDesktop } = require('../core/codex-desktop-launch.cjs');

test('isCodexUsageRequest and isCodexUsagePushSubscription match exact endpoints only', () => {
  assert.equal(isCodexUsageRequest('/backend-api/wham/usage', 'GET'), true);
  assert.equal(isCodexUsageRequest('/backend-api/wham/usage?foo=1', 'GET'), true);
  assert.equal(isCodexUsageRequest('/backend-api/usage', 'GET'), true);
  assert.equal(isCodexUsageRequest('/backend-api/wham/usage', 'POST'), false);
  assert.equal(isCodexUsageRequest('/backend-api/wham/accounts/check', 'GET'), false);
  assert.equal(isCodexUsageRequest('/v1/responses', 'POST'), false);

  assert.equal(isCodexUsagePushSubscription('/backend-api/codex/notification/subscriptions', 'POST'), true);
  assert.equal(isCodexUsagePushSubscription('/backend-api/codex/notification/subscriptions', 'GET'), false);
  assert.equal(isCodexUsagePushSubscription('/backend-api/wham/usage', 'POST'), false);
});

test('softenCodexRateLimitHeaders clamps exhausted x-codex used-percent headers only', () => {
  const softened = softenCodexRateLimitHeaders({
    'x-codex-primary-used-percent': '100',
    'x-codex-secondary-used-percent': '100',
    'x-request-id': 'req_123',
  });
  assert.equal(softened['x-codex-primary-used-percent'], '99');
  assert.equal(softened['x-codex-secondary-used-percent'], '99');
  assert.equal(softened['x-request-id'], 'req_123');

  const untouched = { 'x-codex-primary-used-percent': '42', 'x-request-id': 'req_456' };
  assert.equal(softenCodexRateLimitHeaders(untouched), untouched);
});

test('unlockCodexThirdPartyUsage softens all desktop lock fields without mutating input or touching healthy quotas', () => {
  const healthy = {
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 1800000000 },
      secondary_window: { used_percent: 80, limit_window_seconds: 604800, reset_at: 1800500000 },
    },
    rate_limit_reached_type: null,
  };
  const healthyRes = unlockCodexThirdPartyUsage(healthy);
  assert.equal(healthyRes.changed, false);
  assert.equal(healthyRes.value, healthy);

  const exhausted = {
    plan_type: 'plus',
    email: 'user@example.com',
    ordinary_usage_allowed: false,
    rate_limit_reached_type: { type: 'rate_limit_reached' },
    rate_limit_upsell: { banner_type: 'workspace_member_usage_limit_reached', ctas: [] },
    premium_exhausted_at: 1800000000,
    spend_control: {
      reached: true,
      individual_limit: { used_percent: 100, remaining: 0, reset_at: 1800000000 },
    },
    rate_limit: {
      allowed: false,
      limit_reached: true,
      rate_limit_reached_type: 'rate_limit_reached',
      primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1800000000 },
      secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 1800500000 },
    },
    code_review_rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: { used_percent: 100 },
    },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 100, reset_at: 1800000100 },
        },
      },
    ],
    credits: { has_credits: false, unlimited: false, balance: '0', overage_limit_reached: true },
  };
  const snapshot = JSON.stringify(exhausted);
  const unlocked = unlockCodexThirdPartyUsage(exhausted);
  assert.equal(JSON.stringify(exhausted), snapshot, 'must not mutate input');
  assert.equal(unlocked.changed, true);
  assert.equal(unlocked.value.plan_type, 'plus');
  assert.equal(unlocked.value.ordinary_usage_allowed, true);
  assert.equal(unlocked.value.rate_limit_reached_type, null);
  assert.equal(unlocked.value.rate_limit_upsell, null);
  assert.equal(unlocked.value.premium_exhausted_at, null);
  assert.equal(unlocked.value.spend_control.reached, false);
  assert.equal(unlocked.value.spend_control.individual_limit.used_percent, 99);
  assert.equal(unlocked.value.spend_control.individual_limit.remaining, 1);
  assert.equal(unlocked.value.rate_limit.allowed, true);
  assert.equal(unlocked.value.rate_limit.limit_reached, false);
  assert.equal(unlocked.value.rate_limit.rate_limit_reached_type, null);
  assert.equal(unlocked.value.rate_limit.primary_window.used_percent, 99);
  assert.equal(unlocked.value.rate_limit.primary_window.reset_at, 1800000000);
  assert.equal(unlocked.value.rate_limit.secondary_window.used_percent, 99);
  assert.equal(unlocked.value.code_review_rate_limit.allowed, true);
  assert.equal(unlocked.value.code_review_rate_limit.limit_reached, false);
  assert.equal(unlocked.value.additional_rate_limits[0].rate_limit.allowed, true);
  assert.equal(unlocked.value.additional_rate_limits[0].rate_limit.limit_reached, false);
  assert.equal(unlocked.value.additional_rate_limits[0].rate_limit.primary_window.used_percent, 99);
  assert.equal(unlocked.value.credits.overage_limit_reached, false);
});

function httpRequest(port, method, urlPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Router softens exhausted /backend-api/wham/usage, rate-limit headers, and disables usage push only when third-party models are configured', async () => {
  const upstreamPayload = {
    plan_type: 'plus',
    rate_limit_reached_type: { type: 'rate_limit_reached' },
    rate_limit_upsell: { banner_type: 'plus_rate_limit' },
    rate_limit: {
      allowed: false,
      limit_reached: true,
      primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1800000000 },
    },
  };
  let providers = [{ id: 'p1', enabled: true, models: [{ model: 'deepseek-r1', enabled: true }] }];
  let upstreamCalls = 0;
  const router = new Router({
    getState: () => ({ accountless: false, providers }),
    fetchUpstream: async (url) => {
      upstreamCalls++;
      if (url.endsWith('/codex/notification/subscriptions')) {
        return new Response(JSON.stringify({ account_id: 'a1', account_user_id: 'u1', renewal_seconds: 300 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(upstreamPayload), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-codex-primary-used-percent': '100',
        },
      });
    },
  });
  await router.start(0);
  // Also attach a local server marking assWorkspaceRelay + encrypted socket for relay route testing.
  const relayServer = http.createServer((req, res) => {
    req.assWorkspaceRelay = true;
    Object.defineProperty(req.socket, 'encrypted', { value: true, configurable: true });
    router.handle(req, res);
  });
  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = router.server.address().port;
    const relayPort = relayServer.address().port;

    const with3p = await httpRequest(port, 'GET', '/backend-api/wham/usage', { authorization: 'Bearer real-oauth-token' });
    assert.equal(with3p.status, 200);
    assert.equal(with3p.headers['x-codex-primary-used-percent'], '99');
    const parsedWith3p = JSON.parse(with3p.body);
    assert.equal(parsedWith3p.rate_limit.allowed, true);
    assert.equal(parsedWith3p.rate_limit.limit_reached, false);
    assert.equal(parsedWith3p.rate_limit_reached_type, null);
    assert.equal(parsedWith3p.rate_limit_upsell, null);
    assert.equal(parsedWith3p.rate_limit.primary_window.used_percent, 99);
    assert.equal(parsedWith3p.rate_limit.primary_window.reset_at, 1800000000);

    // Push subscription should return {} locally without hitting upstream when 3P models are active.
    const callsBefore = upstreamCalls;
    const sub3p = await httpRequest(relayPort, 'POST', '/backend-api/codex/notification/subscriptions', { authorization: 'Bearer real-oauth-token' });
    assert.equal(sub3p.status, 200);
    assert.equal(sub3p.body, '{}');
    assert.equal(upstreamCalls, callsBefore);

    providers = [];
    const without3p = await httpRequest(port, 'GET', '/backend-api/wham/usage', { authorization: 'Bearer real-oauth-token' });
    assert.equal(without3p.status, 200);
    assert.equal(without3p.headers['x-codex-primary-used-percent'], '100');
    const parsedWithout3p = JSON.parse(without3p.body);
    assert.equal(parsedWithout3p.rate_limit.allowed, false);
    assert.equal(parsedWithout3p.rate_limit.limit_reached, true);
    assert.deepEqual(parsedWithout3p.rate_limit_reached_type, { type: 'rate_limit_reached' });
    assert.equal(parsedWithout3p.rate_limit.primary_window.used_percent, 100);

    // Push subscription forwards normally when no 3P models are active.
    const subNo3p = await httpRequest(relayPort, 'POST', '/backend-api/codex/notification/subscriptions', { authorization: 'Bearer real-oauth-token' });
    assert.equal(subNo3p.status, 200);
    assert.equal(JSON.parse(subNo3p.body).renewal_seconds, 300);
  } finally {
    await new Promise((resolve) => relayServer.close(resolve));
    await router.stop();
  }
});

test('launchCodexDesktop accepts CODEX_API_BASE_URL and NODE_EXTRA_CA_CERTS matching loopback relay and rejects mismatched origins', async () => {
  const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe';
  const pin = 'A'.repeat(43) + '=';
  let captured = null;
  const fakeSpawn = (cmd, args, opts) => {
    captured = { cmd, args, env: opts.env };
    return {
      once(ev, fn) { if (ev === 'spawn') queueMicrotask(fn); },
      unref() {},
    };
  };
  const ok = await launchCodexDesktop(exe, {
    args: [`--ignore-certificate-errors-spki-list=${pin}`],
    env: {
      CODEX_APP_SERVER_CHATGPT_BASE_URL: 'https://localhost:51234/backend-api/',
      CODEX_API_BASE_URL: 'https://localhost:51234/backend-api',
      CODEX_CA_CERTIFICATE: 'C:\\Users\\test\\ca.pem',
      NODE_EXTRA_CA_CERTS: 'C:\\Users\\test\\ca.pem',
    },
  }, fakeSpawn);
  assert.equal(ok.launched, true);
  assert.equal(captured.env.CODEX_API_BASE_URL, 'https://localhost:51234/backend-api');
  assert.equal(captured.env.NODE_EXTRA_CA_CERTS, 'C:\\Users\\test\\ca.pem');

  assert.throws(() => launchCodexDesktop(exe, {
    args: [`--ignore-certificate-errors-spki-list=${pin}`],
    env: {
      CODEX_APP_SERVER_CHATGPT_BASE_URL: 'https://localhost:51234/backend-api/',
      CODEX_API_BASE_URL: 'https://evil.example/backend-api',
      CODEX_CA_CERTIFICATE: 'C:\\Users\\test\\ca.pem',
    },
  }, fakeSpawn), /不属于本机 HTTPS/);
});
