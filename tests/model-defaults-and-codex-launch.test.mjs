import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inferProtocol, contextDefault, maxOutputDefault } = require('../core/presets.cjs');
const { normalizeModel } = require('../core/models.cjs');
const { openCodexDesktop } = require('../core/codex-desktop-launch.cjs');

test('automatic model injection defaults align with latest vendor specs', () => {
  const cases = [
    // Anthropic Claude
    [{ brand: 'anthropic', baseUrl: 'https://api.anthropic.com' }, 'claude-sonnet-4-6', 'anthropic', 1000000, 128000],
    [{ brand: 'anthropic', baseUrl: 'https://api.anthropic.com' }, 'claude-opus-4-7', 'anthropic', 1000000, 128000],
    [{ brand: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' }, 'anthropic/claude-opus-5', 'anthropic', 1000000, 128000],
    [{ brand: 'anthropic', baseUrl: 'https://api.anthropic.com' }, 'claude-sonnet-4-5', 'anthropic', 200000, 64000],
    // OpenAI
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'gpt-6-astra', 'openai-responses', 1050000, 128000],
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'gpt-5.6', 'openai-responses', 1050000, 128000],
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'gpt-5.4', 'openai-responses', 1050000, 128000],
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'gpt-5', 'openai-responses', 400000, 128000],
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'gpt-4.1', 'openai-responses', 1047576, 32768],
    [{ brand: 'openai', baseUrl: 'https://api.openai.com/v1' }, 'o4-mini', 'openai-responses', 200000, 100000],
    // Google Gemini
    [{ brand: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireApi: 'openai-chat' }, 'gemini-3-pro', 'openai-chat', 1048576, 65536],
    [{ brand: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireApi: 'openai-chat' }, 'gemini-2.5-flash', 'openai-chat', 1048576, 65536],
    // DeepSeek
    [{ brand: 'deepseek', baseUrl: 'https://api.deepseek.com', wireApi: 'openai-chat' }, 'deepseek-v4-flash', 'openai-responses', 1048576, 131072],
    [{ brand: 'deepseek', baseUrl: 'https://api.deepseek.com', wireApi: 'openai-chat' }, 'deepseek-v4', 'openai-responses', 1048576, 131072],
    [{ brand: 'deepseek', baseUrl: 'https://api.deepseek.com', wireApi: 'openai-chat' }, 'deepseek-reasoner', 'openai-chat', 131072, 65536],
    [{ brand: 'deepseek', baseUrl: 'https://api.deepseek.com', wireApi: 'openai-chat' }, 'deepseek-chat', 'openai-chat', 131072, 8192],
    // Zhipu GLM
    [{ brand: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', wireApi: 'openai-chat' }, 'glm-5', 'openai-chat', 200000, 128000],
    [{ brand: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', wireApi: 'openai-chat' }, 'glm-4.5', 'openai-chat', 200000, 65536],
    // Kimi / Moonshot
    [{ brand: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1', wireApi: 'openai-chat' }, 'kimi-k3-pro', 'openai-chat', 1000000, 131072],
    [{ brand: 'kimi', baseUrl: 'https://api.kimi.com/coding/v1', wireApi: 'openai-chat' }, 'kimi-k2.5', 'openai-chat', 262144, 131072],
    // MiniMax & Xiaomi MiMo
    [{ brand: 'minimax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'openai-responses' }, 'minimax-m3', 'openai-responses', 1000000, 128000],
    [{ brand: 'minimax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'openai-responses' }, 'minimax-m2.5', 'openai-responses', 204800, 128000],
    [{ brand: 'xiaomi', baseUrl: 'https://api.xiaomimimo.com/v1', wireApi: 'openai-responses' }, 'mimo-v2-pro', 'openai-responses', 1048576, 128000],
    // Qwen & Grok
    [{ brand: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', wireApi: 'openai-chat' }, 'qwen3.5-plus', 'openai-chat', 1000000, 65536],
    [{ brand: 'xai', baseUrl: 'https://api.x.ai/v1', wireApi: 'openai-chat' }, 'grok-4.5', 'openai-chat', 500000, 128000],
    [{ brand: 'xai', baseUrl: 'https://api.x.ai/v1', wireApi: 'openai-chat' }, 'grok-4-fast', 'openai-chat', 2000000, 128000],
  ];

  for (const [provider, modelId, expectedProto, expectedCtx, expectedOut] of cases) {
    assert.equal(inferProtocol(provider, modelId), expectedProto, `${modelId} protocol`);
    assert.equal(contextDefault(provider, modelId, expectedProto), expectedCtx, `${modelId} context`);
    assert.equal(maxOutputDefault(provider, modelId), expectedOut, `${modelId} maxOutput`);
    const normalized = normalizeModel({ model: modelId }, provider);
    assert.equal(normalized.wireApi, expectedProto, `${modelId} normalized wireApi`);
    assert.equal(normalized.contextWindow, expectedCtx, `${modelId} normalized contextWindow`);
    assert.equal(normalized.maxOutputTokens, expectedOut, `${modelId} normalized maxOutputTokens`);
  }
});

test('openCodexDesktop launches directly with relay options without slow process preview and falls back cleanly', async () => {
  const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe';
  let launchedWith = null;
  let nativeOpened = 0;
  const relayOptions = {
    args: ['--ignore-certificate-errors-spki-list=' + 'A'.repeat(43) + '='],
    env: {
      CODEX_APP_SERVER_CHATGPT_BASE_URL: 'https://localhost:54321/backend-api/',
      CODEX_CA_CERTIFICATE: 'C:\\Users\\test\\ca.pem',
    },
  };

  const withRelay = await openCodexDesktop({
    desktop: () => exe,
    rediscover: async () => {},
    workspaceOptions: async () => relayOptions,
    openNative: async () => { nativeOpened++; return ''; },
    launchDesktop: async (pathArg, opts) => { launchedWith = { pathArg, opts }; return { launched: true }; },
  });
  assert.equal(withRelay.ok, true);
  assert.equal(nativeOpened, 0);
  assert.equal(launchedWith.pathArg, exe);
  assert.equal(launchedWith.opts, relayOptions);

  const fallback = await openCodexDesktop({
    desktop: () => exe,
    rediscover: async () => {},
    workspaceOptions: async () => { throw Error('unavailable'); },
    openNative: async () => { nativeOpened++; return ''; },
  });
  assert.equal(fallback.ok, true);
  assert.equal(nativeOpened, 1);
});
