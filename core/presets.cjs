// Provider/model compatibility defaults.
// Explicit imported model settings always take precedence. See SOURCES.md.
const { isDecisionModel } = require("./decision.mjs");
const PROVIDER_PRESETS = [
  [
    "deepseek",
    "DeepSeek 官方",
    "https://api.deepseek.com",
    "openai-chat",
    "deepseek",
  ],
  [
    "zhipu-cn",
    "智谱 GLM 中国版",
    "https://open.bigmodel.cn/api/coding/paas/v4",
    "openai-chat",
    "zhipu",
  ],
  [
    "zhipu-intl",
    "智谱 GLM 国际版",
    "https://api.z.ai/api/coding/paas/v4",
    "openai-chat",
    "zhipu",
  ],
  [
    "kimi",
    "Moonshot Kimi",
    "https://api.moonshot.cn/v1",
    "openai-chat",
    "kimi",
  ],
  [
    "kimi-plan",
    "Kimi For Coding",
    "https://api.kimi.com/coding/v1",
    "openai-chat",
    "kimi",
  ],
  [
    "minimax-cn",
    "MiniMax 中国版",
    "https://api.minimaxi.com/v1",
    "openai-responses",
    "minimax",
  ],
  [
    "minimax-intl",
    "MiniMax 国际版",
    "https://api.minimax.io/v1",
    "openai-responses",
    "minimax",
  ],
  [
    "mimo",
    "小米 MiMo",
    "https://api.xiaomimimo.com/v1",
    "openai-responses",
    "xiaomi",
  ],
  [
    "mimo-plan",
    "小米 MiMo Plan",
    "https://token-plan-cn.xiaomimimo.com/v1",
    "openai-responses",
    "xiaomi",
  ],
  [
    "openrouter",
    "OpenRouter",
    "https://openrouter.ai/api/v1",
    "openai-chat",
    "openrouter",
  ],
  [
    "opencode-go",
    "OpenCode Go",
    "https://opencode.ai/zen/go/v1",
    "openai-chat",
    "opencode-go",
  ],
].map(([id, name, baseUrl, wireApi, brand]) => ({
  id,
  name,
  baseUrl,
  wireApi,
  brand,
  network: "system",
}));
for (const service of require("./official-services.cjs").OFFICIAL_SERVICES)
  for (const preset of service.profiles)
    if (!PROVIDER_PRESETS.some((p) => p.id === preset.id))
      PROVIDER_PRESETS.push(preset);
function tail(model) {
  return model.trim().toLowerCase().split("/").at(-1);
}
function inferProtocol(provider, model) {
  const m = tail(model);
  if (isDecisionModel(provider, model))
    return "systemone";
  let host = "";
  try {
    host = new URL(provider.baseUrl).hostname;
  } catch {}
  if (host === "opencode.ai") {
    if (/^(claude|qwen|minimax)/.test(m)) return "anthropic";
    if (/^(gpt|o[134](?:-|$)|grok|muse-spark)/.test(m)) return "openai-responses";
    return "openai-chat";
  }
  if (host === "api.deepseek.com" && /^deepseek-v4(?:\b|-)/.test(m))
    return "openai-responses";
  if (m.startsWith("gpt") || /^o[134](?:\b|-)/.test(m) || host === "api.openai.com")
    return "openai-responses";
  if (m.startsWith("claude") || host === "api.anthropic.com")
    return "anthropic";
  if (
    [
      "api.minimaxi.com",
      "api.minimax.io",
      "api.xiaomimimo.com",
      "token-plan-cn.xiaomimimo.com",
    ].includes(host)
  )
    return "openai-responses";
  return provider.wireApi || "openai-chat";
}
function contextDefault(provider, model, wireApi) {
  const m = tail(model),
    brand = provider?.brand;
  // Anthropic Claude: 4.6 / 4.7 / 4.8 / 5.x (Opus, Sonnet, Haiku, Fable, Mythos) = 1M; older = 200K.
  if (/^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4[.-][6-9]|[5-9])(?:\b|-|\.)/.test(m))
    return 1000000;
  if (m.startsWith("claude")) return 200000;
  // OpenAI: GPT-6 / GPT-5.4+ = 1.05M; GPT-5.0..5.3 = 400K; GPT-4.1 = 1M; GPT-4o = 128K; o1/o3/o4 = 200K.
  if (/^gpt-(?:[6-9]|5\.[4-9])(?:\b|-)/.test(m)) return 1050000;
  if (/^gpt-5(?:\.[0-3])?(?:\b|-)/.test(m)) return 400000;
  if (/^gpt-4\.1(?:\b|-)/.test(m)) return 1047576;
  if (/^gpt-4o(?:\b|-)/.test(m)) return 128000;
  if (/^o[134](?:\b|-)/.test(m)) return 200000;
  // Google Gemini: 2.0 / 2.5 / 3.x = 1M.
  if (/^gemini-(?:2\.[05]|[3-9])(?:\b|-|\.)/.test(m) || brand === "google" || brand === "gemini")
    return 1048576;
  // DeepSeek: V4 family = 1M; V3 / chat / reasoner / R1 = 128K.
  if (/^deepseek-v4(?:\b|-)/.test(m)) return 1048576;
  if (/^deepseek-(?:chat|reasoner|r1|v3)(?:\b|-)/.test(m)) return 131072;
  if (brand === "deepseek" || m.startsWith("deepseek")) return 1048576;
  // Zhipu GLM: GLM-5-long = 1M; GLM-4.5+ / GLM-5+ = 200K; older GLM-4 = 128K.
  if (/^glm-5.*-long(?:\b|-)/.test(m)) return 1000000;
  if (/^glm-(?:[5-9]|4\.[5-9])(?:\b|-|\.)/.test(m)) return 200000;
  if (/^glm-4(?:\b|-)/.test(m)) return 131072;
  if (brand === "zhipu" || m.startsWith("glm")) return 200000;
  // Moonshot Kimi: K3+ = 1M; K2 / K2.5 / kimi-for-coding = 256K.
  if (/^kimi-k[3-9](?:\b|-|\.)/.test(m)) return 1000000;
  if (brand === "kimi" || m.startsWith("kimi") || m.startsWith("moonshot"))
    return 262144;
  // MiniMax: M3+ = 1M; M2 / M2.5 / M2.7 = 200K.
  if (/^minimax-m[3-9](?:\b|-|\.)/.test(m)) return 1000000;
  if (brand === "minimax" || m.startsWith("minimax")) return 204800;
  // Xiaomi MiMo: v2 / flagship = 1M.
  if (brand === "xiaomi" || m.startsWith("mimo")) return 1048576;
  // Qwen: Qwen4 / Qwen3.5 / Qwen3-Coder / Max / Plus = 1M; Qwen3 standard = 256K.
  if (/^qwen(?:[4-9]|-[4-9]|3\.5|3-coder|3-max|-max|-plus)(?:\b|-|\.)/.test(m))
    return 1000000;
  if (brand === "qwen" || m.startsWith("qwen")) return 262144;
  // xAI Grok: Grok 4-fast = 2M; Grok 4.5+ = 500K; Grok 4 = 256K; Grok 3 = 128K.
  if (/^grok-4(?:\.\d+)?-fast(?:\b|-)/.test(m)) return 2000000;
  if (/^grok-(?:[5-9]|4\.[5-9])(?:\b|-|\.)/.test(m)) return 500000;
  if (/^grok-4(?:\b|-|\.)/.test(m)) return 256000;
  if (brand === "xai" || m.startsWith("grok")) return 131072;
  // StepFun & Mistral
  if (brand === "stepfun" || m.startsWith("step-")) return 256000;
  if (brand === "mistral" || /^(?:mistral|codestral|devstral)/.test(m)) return 262144;
  if (wireApi === "anthropic") return 200000;
  return 272000;
}
function maxOutputDefault(provider, model, fallback = 131072) {
  const m = tail(model),
    brand = provider?.brand;
  // Anthropic Claude: 4.6+ / 5.x = 128K; 3.7 / 4.0 / 4.5 = 64K; 3.5 = 8K.
  if (/^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4[.-][6-9]|[5-9])(?:\b|-|\.)/.test(m))
    return 128000;
  if (/^claude-(?:opus|sonnet|haiku)-(?:4(?:[.-][0-5])?|3[.-]7)(?:\b|-|\.)/.test(m))
    return 64000;
  if (/^claude-3[.-]5(?:\b|-)/.test(m)) return 8192;
  // OpenAI: GPT-5/6 = 128K; o1/o3/o4 = 100K; GPT-4.1 = 32K; GPT-4o = 16K.
  if (/^gpt-[5-9](?:\b|-|\.)/.test(m)) return 128000;
  if (/^o[134](?:\b|-)/.test(m)) return 100000;
  if (/^gpt-4\.1(?:\b|-)/.test(m)) return 32768;
  if (/^gpt-4o(?:\b|-)/.test(m)) return 16384;
  // Google Gemini: 2.5 / 3.x = 64K; older 2.0 / 1.5 = 8K.
  if (/^gemini-(?:2\.5|[3-9])(?:\b|-|\.)/.test(m) || brand === "google" || brand === "gemini")
    return 65536;
  if (/^gemini-(?:2\.0|1\.5)(?:\b|-)/.test(m)) return 8192;
  // DeepSeek: V4 = 128K safe ceiling; R1/reasoner = 64K; V3/chat = 8K.
  if (/^deepseek-v4(?:\b|-)/.test(m)) return 131072;
  if (/^deepseek-(?:reasoner|r1)(?:\b|-)/.test(m)) return 65536;
  if (/^deepseek-(?:chat|v3)(?:\b|-)/.test(m)) return 8192;
  // Zhipu GLM: GLM-5 = 128K; GLM-4.5..4.7 = 64K.
  if (/^glm-[5-9](?:\b|-|\.)/.test(m)) return 128000;
  if (/^glm-4\.[5-9](?:\b|-|\.)/.test(m)) return 65536;
  // Moonshot Kimi / MiniMax / Xiaomi MiMo
  if (brand === "kimi" || m.startsWith("kimi") || m.startsWith("moonshot")) return 131072;
  if (/^minimax-m(?:[3-9]|2\.[5-9])(?:\b|-|\.)/.test(m)) return 128000;
  if (brand === "minimax" || m.startsWith("minimax")) return 65536;
  if (brand === "xiaomi" || m.startsWith("mimo")) return 128000;
  // Qwen / Grok / Mistral / StepFun
  if (brand === "qwen" || m.startsWith("qwen")) return 65536;
  if (/^grok-[4-9](?:\b|-|\.)/.test(m)) return 128000;
  if (brand === "xai" || m.startsWith("grok")) return 65536;
  if (brand === "stepfun" || m.startsWith("step-")) return 65536;
  if (brand === "mistral" || /^(?:mistral|codestral|devstral)/.test(m)) return 65536;
  return fallback;
}
module.exports = { PROVIDER_PRESETS, tail, inferProtocol, contextDefault, maxOutputDefault };
