const crypto = require("node:crypto");
const { codexApiMetadata, codexImageMetadata } = require('./deepseek-compat.cjs');
const { DEFAULT_OUTPUT_TOKENS } = require('./output-tokens.cjs');
const { compactTokenLimit } = require('./context-budget.cjs');
const { CONFIG_LIMITS, checkSize, validateProviders } = require('./config-limits.cjs');
const { tail, inferProtocol, contextDefault, maxOutputDefault } = require("./presets.cjs");
const { normalizeBalance } = require("./balance.cjs");
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const PROTOCOLS = ["openai-responses", "openai-chat", "anthropic", "systemone"];
const THINKING_MODES = ["auto", "adaptive", "budget", "effort-only", "off"];
const THINKING_RECTIFIERS = ["auto", "strip", "off"];
const PROMPT_CACHE_MODES = ["auto", "off"];
const REASONING_REPLAY_MODES = ["auto", "always", "never"];
const ANTHROPIC_BETA_MODES = ["auto", "safe-only", "passthrough", "strip"];
const FORBIDDEN_OVERRIDE_FIELDS = new Set(["model", "stream", "messages", "input"]);
const FORBIDDEN_STRIP_FIELDS = new Set(["model", "stream", "messages", "input", "tools", "tool_choice"]);
const MAX_EXTRA_BODY_BYTES = 16 * 1024;
const MAX_STRIP_FIELDS = 40;
function checkJsonDepth(value, depth = 0) {
  if (depth > 6) throw new Error("额外请求体（extraBody）嵌套层数不能超过 6 层");
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) checkJsonDepth(item, depth + 1);
  } else {
    for (const key of Object.keys(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key))
        throw new Error(`额外请求体包含受保护字段：${key}`);
      checkJsonDepth(value[key], depth + 1);
    }
  }
}
function normalizeExtraBody(raw) {
  if (raw == null || raw === "") return undefined;
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); }
    catch { throw new Error("额外请求体（extraBody）须为有效 JSON 对象"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("额外请求体（extraBody）须为 JSON 对象");
  checkJsonDepth(value);
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OVERRIDE_FIELDS.has(key))
      throw new Error(`额外请求体不允许覆盖关键路由字段：${key}`);
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > MAX_EXTRA_BODY_BYTES)
    throw new Error("额外请求体（extraBody）不能超过 16 KiB");
  return Object.keys(value).length ? JSON.parse(serialized) : undefined;
}
function normalizeStripFields(raw) {
  if (raw == null || raw === "") return undefined;
  const list = typeof raw === "string"
    ? raw.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean)
    : Array.isArray(raw) ? raw : null;
  if (!list) throw new Error("禁用字段（stripFields）须为字段名数组或逗号分隔文本");
  const out = [];
  for (const item of list) {
    if (typeof item !== "string" || !/^[a-z][\w.-]{0,79}$/i.test(item) ||
        item.split(".").some((seg) => !seg || ["__proto__", "constructor", "prototype"].includes(seg)))
      throw new Error(`禁用字段名称无效：${item}`);
    const root = item.split(".")[0];
    if (FORBIDDEN_STRIP_FIELDS.has(root))
      throw new Error(`不允许禁用关键协议字段：${item}`);
    if (!out.includes(item)) out.push(item);
  }
  if (out.length > MAX_STRIP_FIELDS) throw new Error(`禁用字段数量不能超过 ${MAX_STRIP_FIELDS} 个`);
  return out.length ? out : undefined;
}
function normalizeProtocolPaths(raw) {
  if (raw == null || raw === "") return undefined;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new Error("自定义协议路径须为对象");
  const out = {};
  for (const protocol of PROTOCOLS) {
    const val = raw[protocol];
    if (val == null) continue;
    if (typeof val !== "string") throw new Error(`协议 ${protocol} 的自定义路径须为字符串`);
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (trimmed.length > 300 || /[\x00-\x1f\x7f?#\\]/.test(trimmed))
      throw new Error(`协议 ${protocol} 的自定义路径包含无效字符`);
    if (trimmed.startsWith("/")) {
      if (trimmed.split("/").includes(".."))
        throw new Error(`协议 ${protocol} 的自定义路径不能包含 ..`);
      out[protocol] = trimmed.replace(/\/+$/, "") || "/";
    } else {
      let u;
      try { u = new URL(trimmed); } catch { throw new Error(`协议 ${protocol} 的自定义路径须以 / 开头或为完整 HTTPS 地址`); }
      if (u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)))
        throw new Error(`协议 ${protocol} 的远程自定义地址必须使用 HTTPS`);
      if (u.username || u.password || u.search || u.hash)
        throw new Error(`协议 ${protocol} 的自定义地址不能包含凭据、查询或片段`);
      out[protocol] = u.toString().replace(/\/+$/, "");
    }
  }
  return Object.keys(out).length ? out : undefined;
}
const normalizeEffort = (x) => (x === "middle" ? "medium" : x);
const displayEffort = (x) => (x === "middle" ? "medium" : x);
// Public gateway model IDs use ASS branding. Keep storage IDs stable so account
// bindings, key identity, test history and old conversations remain intact.
const codexProviderId = (id) => "ASS_" + crypto.createHash("sha256").update(id).digest("hex").slice(0, 24);
const codexModelId = (provider, model) => codexProviderId(provider) + "::" + model;
function defaults(
  provider,
  model,
  officialModels = [],
  wireApi = inferProtocol(provider, model),
) {
  const cached =
    provider.id === "official"
      ? officialModels.find((m) => m.slug === model)
      : null;
  if (cached)
    return {
      contextWindow: cached.context_window || 272000,
      contextSource: "Codex 本机模型目录",
      efforts: (
        cached.supported_reasoning_levels || [
          { effort: "low" },
          { effort: "medium" },
          { effort: "high" },
        ]
      )
        .map((x) => displayEffort(x.effort || x))
        .filter((x) => EFFORTS.includes(x)),
      defaultEffort: displayEffort(cached.default_reasoning_level || "medium"),
    };
  return {
    contextWindow: contextDefault(provider, model, wireApi),
    contextSource: "供应商 / 模型默认值",
    efforts: tail(model).startsWith("gpt") ? [...EFFORTS] : EFFORTS.slice(0, 5),
    defaultEffort: "medium",
  };
}
function normalizeModel(raw, provider, officialModels = []) {
  if (typeof raw === "string") raw = { model: raw };
  if (
    !raw ||
    typeof raw.model !== "string" ||
    !raw.model.trim() ||
    raw.model.length > 250 ||
    /[\x00-\x1f\x7f]/.test(raw.model)
  )
    throw new Error("模型名称无效");
  const wireApi = raw.wireApi === "decision" ? "systemone" : raw.wireApi || inferProtocol(provider, raw.model);
  if (!PROTOCOLS.includes(wireApi)) throw new Error(`不支持的协议：${wireApi}`);
  if (wireApi === "systemone") {
    const requestPath = normalizeProtocolPaths({ systemone: raw.requestPath })?.systemone;
    return {
      model: raw.model.trim(),
      displayName: typeof raw.displayName === "string" && raw.displayName.trim()
        ? raw.displayName.trim().slice(0, 250) : raw.model.trim(),
      wireApi,
      enabled: raw.enabled !== false,
      ...(requestPath ? { requestPath } : {}),
    };
  }
  const base = defaults(provider, raw.model, officialModels, wireApi);
  const efforts = [
    ...new Set((raw.efforts || base.efforts).map(displayEffort)),
  ].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  if (!efforts.length || efforts.some((x) => !EFFORTS.includes(x)))
    throw new Error("至少选择一个有效思维强度");
  const contextWindow = Number(raw.contextWindow ?? base.contextWindow);
  if (
    !Number.isSafeInteger(contextWindow) ||
    contextWindow < 4096 ||
    contextWindow > 10000000
  )
    throw new Error("上下文长度须为 4096～10000000 的整数");
  const selected = displayEffort(raw.defaultEffort || base.defaultEffort);
  if (
    raw.displayName != null &&
    (typeof raw.displayName !== "string" ||
      raw.displayName.length > 250 ||
      /[\x00-\x1f\x7f]/.test(raw.displayName))
  )
    throw new Error("显示名称无效");
  if (raw.supportsImages !== undefined && typeof raw.supportsImages !== 'boolean')
    throw new Error("图片输入能力须为布尔值");
  const supportsImages = raw.supportsImages ?? raw.declared?.vision;
  const thinkingMode = raw.thinkingMode == null || raw.thinkingMode === "" ? "auto" : String(raw.thinkingMode);
  if (!THINKING_MODES.includes(thinkingMode)) throw new Error(`不支持的思考转换模式：${thinkingMode}`);
  const thinkingRectifier = raw.thinkingRectifier == null || raw.thinkingRectifier === "" ? "auto" : String(raw.thinkingRectifier);
  if (!THINKING_RECTIFIERS.includes(thinkingRectifier)) throw new Error(`不支持的思考签名整流模式：${thinkingRectifier}`);
  const promptCache = raw.promptCache == null || raw.promptCache === "" ? "auto" : String(raw.promptCache);
  if (!PROMPT_CACHE_MODES.includes(promptCache)) throw new Error(`不支持的 Prompt Cache 模式：${promptCache}`);
  const reasoningReplay = raw.reasoningReplay == null || raw.reasoningReplay === "" ? "auto" : String(raw.reasoningReplay);
  if (!REASONING_REPLAY_MODES.includes(reasoningReplay)) throw new Error(`不支持的历史思考回传模式：${reasoningReplay}`);
  if (raw.parseThinkTags !== undefined && typeof raw.parseThinkTags !== "boolean")
    throw new Error("<think> 标签解析开关须为布尔值");
  const extraBody = normalizeExtraBody(raw.extraBody);
  const stripFields = normalizeStripFields(raw.stripFields);
  return {
    model: raw.model.trim(),
    displayName: raw.displayName?.trim() || raw.model.trim(),
    wireApi,
    contextWindow,
    contextSource:
      raw.contextSource ||
      (raw.contextWindow ? "导入 / 手动配置" : base.contextSource),
    efforts,
    defaultEffort: efforts.includes(selected) ? selected : efforts[0],
    enabled: raw.enabled !== false,
    ...(typeof supportsImages === 'boolean' ? { supportsImages } : {}),
    ...(thinkingMode !== "auto" ? { thinkingMode } : {}),
    ...(thinkingRectifier !== "auto" ? { thinkingRectifier } : {}),
    ...(promptCache !== "auto" ? { promptCache } : {}),
    ...(reasoningReplay !== "auto" ? { reasoningReplay } : {}),
    ...(raw.parseThinkTags === false ? { parseThinkTags: false } : {}),
    ...(extraBody ? { extraBody } : {}),
    ...(stripFields ? { stripFields } : {}),
    maxOutputTokens: Math.min(
      contextWindow,
      Math.max(1024, Number(raw.maxOutputTokens) || maxOutputDefault(provider, raw.model, DEFAULT_OUTPUT_TOKENS)),
    ),
  };
}
function normalizeHeaders(raw) {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("额外请求头须为 JSON 对象");
    }
  }
  if (Array.isArray(raw) || typeof raw !== "object")
    throw new Error("额外请求头须为 JSON 对象");
  const forbidden =
    /^(host|connection|content-length|transfer-encoding|authorization|proxy-authorization|cookie|chatgpt-account-id|x-api-key)$/i;
  for (const [k, v] of Object.entries(raw))
    if (
      !/^[\w-]+$/.test(k) ||
      forbidden.test(k) ||
      typeof v !== "string" ||
      /[\r\n]/.test(v)
    )
      throw new Error(`无效或受保护的请求头：${k}`);
  return raw;
}
function officialModel(native, override = {}, officialModels = []) {
  return { ...normalizeModel({ model: native.slug, displayName: override.displayName || native.display_name,
    enabled: override.enabled !== false, supportsImages: override.supportsImages },
    { id: 'official', wireApi: 'openai-responses' }, officialModels),
  nativeSupportsImages: native.input_modalities?.includes('image') === true };
}
function normalizeProvider(raw, officialModels = []) {
  if (!raw || typeof raw !== "object") throw new Error("供应商配置无效");
  if (/[\x00-\x1f\x7f]/.test(String(raw.apiKey || ''))) throw Error('API Key 含无效控制字符');
  const id = raw.id || "ass_" + crypto.randomBytes(6).toString("hex");
  if (!/^[\w-]{1,100}$/.test(id) || id === "official")
    throw new Error("供应商 ID 无效");
  const url = new URL(raw.baseUrl);
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
  )
    throw new Error("远程供应商必须使用 HTTPS");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("基础地址不能包含凭据、查询或片段");
  const wireApi =
    raw.wireApi === "responses"
      ? "openai-responses"
      : raw.wireApi || "openai-responses";
  if (!PROTOCOLS.includes(wireApi)) throw new Error("供应商协议不支持");
  const anthropicBetaMode = raw.anthropicBetaMode == null || raw.anthropicBetaMode === "" ? "auto" : String(raw.anthropicBetaMode);
  if (!ANTHROPIC_BETA_MODES.includes(anthropicBetaMode)) throw new Error(`不支持的 anthropic-beta 过滤模式：${anthropicBetaMode}`);
  const protocolPaths = normalizeProtocolPaths(raw.protocolPaths);
  const p = {
    id,
    name: String(raw.name || id).slice(0, 80),
    brand: String(raw.brand || "generic"),
    baseUrl: url.toString().replace(/\/$/, ""),
    apiKey: String(raw.apiKey || "").trim(),
    wireApi,
    network: ["direct", "direct-doh"].includes(raw.network) ? raw.network : "system",
    extraHeaders: normalizeHeaders(raw.extraHeaders),
    enabled: raw.enabled !== false,
    ...(anthropicBetaMode !== "auto" ? { anthropicBetaMode } : {}),
    ...(protocolPaths ? { protocolPaths } : {}),
  };
  const list = raw.models?.length
    ? raw.models
    : raw.model
      ? [{ model: raw.model }]
      : [];
  if (!Array.isArray(list) || list.length > CONFIG_LIMITS.models) throw Error('每个供应商的模型数量超过 10000 上限');
  p.models = list.map((m) => normalizeModel(m, p, officialModels));
  p.balance = normalizeBalance(raw.balance);
  if (raw.nativeCatalogInitialized === true) p.nativeCatalogInitialized = true;
  if (Array.isArray(raw.nativeImportedModels)) p.nativeImportedModels = [...new Set(raw.nativeImportedModels
    .filter((m) => typeof m === "string" && m.length <= 250 && !/[\x00-\x1f]/.test(m)))].slice(0, 10000);
  if (new Set(p.models.map((m) => m.model)).size !== p.models.length)
    throw new Error("同一供应商中存在重复模型");
  return p;
}
function parseImport(raw, officialModels = []) {
  if (!raw || !Array.isArray(raw.providers))
    throw new Error("请选择包含 providers 列表的配置 JSON 文件");
  if (raw.providers.length > CONFIG_LIMITS.providers) throw Error('供应商数量超过 100 上限');
  checkSize(JSON.stringify(raw, null, 2));
  const providers = raw.providers.map((p) =>
    normalizeProvider(p, officialModels),
  );
  if (new Set(providers.map((p) => p.id)).size !== providers.length)
    throw new Error("导入文件包含重复供应商 ID");
  validateProviders(providers);
  return providers;
}
function endpoint(base, protocol, suffix = "") {
  const u = new URL(base);
  const root = u.pathname.replace(/\/$/, "");
  const tail =
    protocol === "anthropic"
      ? "messages"
      : protocol === "openai-chat"
        ? "chat/completions"
        : protocol === "systemone" ? "systemone" : "responses";
  if (protocol === "systemone" && root.endsWith("/systemone")) return u.toString();
  u.pathname = `${/\/v\d+(?:beta\d*)?(?:\/openai)?$/.test(root) ? root : root + "/v1"}/${tail}${suffix}`;
  return u.toString();
}
const DEFAULT_CATALOG_INSTRUCTIONS = 'You are a coding assistant. Follow user instructions and use the provided tools when needed.';
function catalogInstructions(model) {
  const legacy = model.base_instructions, modern = model.model_messages?.instructions_template;
  if ((legacy != null && typeof legacy !== 'string') || (modern != null && typeof modern !== 'string'))
    throw Error(`模型 ${model.slug} 的指令字段必须为字符串`);
  // Older CLIs require the legacy field even when the desktop cache supplies a
  // modern template. Mirror its literal text, including intentional emptiness;
  // never replace native prompts or change their structured metadata.
  if (typeof legacy === 'string') return model;
  return { ...model, base_instructions: typeof modern === 'string' ? modern : DEFAULT_CATALOG_INSTRUCTIONS };
}
function compatibleCatalogModel(model) {
  const entry = catalogInstructions(model);
  // Codex 0.146 requires this flag; newer catalogs no longer emit it. Keep an
  // explicit native value, and use the conservative legacy value when absent.
  if (entry.supports_parallel_tool_calls == null) return { ...entry, supports_parallel_tool_calls: false };
  if (typeof entry.supports_parallel_tool_calls !== 'boolean')
    throw Error(`模型 ${entry.slug} 的 supports_parallel_tool_calls 必须为布尔值`);
  return entry;
}
// Match only the provider-qualified model's leaf. The route keeps its full ID.
function injectedMetadata(entry, provider, model, nativeModels) {
  const slug = tail(model.model);
  const template = model.wireApi === 'openai-responses' && slug.startsWith('gpt-')
    ? nativeModels.find(candidate => candidate.slug.toLowerCase() === slug) : null;
  if (!template) return codexApiMetadata(entry, provider, model);
  const native = compatibleCatalogModel(template);
  const restored = codexApiMetadata({
    ...entry,
    base_instructions: native.base_instructions,
    model_messages: native.model_messages ?? null,
    experimental_supported_tools: native.experimental_supported_tools ?? [],
    tool_mode: native.tool_mode ?? null,
    shell_type: native.shell_type,
    apply_patch_tool_type: native.apply_patch_tool_type,
    supports_parallel_tool_calls: native.supports_parallel_tool_calls,
  }, provider, model);
  restored.supports_search_tool = native.supports_search_tool === true;
  return restored;
}
function makeCatalog(officialModels, providers, overrides = {}) {
  const baseline = {
    slug: "gpt-6-astra",
    display_name: "GPT-6-Astra",
    description: null,
    context_window: 272000,
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: 0,
    supported_reasoning_levels: ["low", "medium", "high"].map((e) => ({
      effort: e,
      description: e,
    })),
    default_reasoning_level: "medium",
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: null,
    truncation_policy: { mode: "bytes", limit: 10000 },
    experimental_supported_tools: [],
    input_modalities: ["text"],
    supports_reasoning_summaries: false,
    supports_parallel_tool_calls: false,
    tool_mode: "direct",
    base_instructions: DEFAULT_CATALOG_INSTRUCTIONS,
  };
  const templates = (officialModels.length ? officialModels : [baseline]).map(
    (m) => ({ ...baseline, ...m }),
  );
  // Native subscription metadata belongs to Codex, including fields added by
  // a newer release. ASS overrides are local UI preferences, never a catalog
  // replacement for official models (even a stale disabled/renamed override).
  // Add only missing legacy fields required by older CLI consumers.
  const nativeModels = structuredClone(officialModels.length ? officialModels : templates).map(compatibleCatalogModel);
  const apply = (entry, m) => ({
    ...entry,
    context_window: m.contextWindow,
    max_context_window: m.contextWindow,
    auto_compact_token_limit: compactTokenLimit(m.contextWindow),
    // Keep the advertised context window intact in Codex. The separate
    // compact-token limit below triggers native compaction at 90%.
    effective_context_window_percent: 100,
    default_reasoning_level: normalizeEffort(m.defaultEffort),
    supported_reasoning_levels: m.efforts.map((e) => ({
      effort: normalizeEffort(e),
      description: `${e}（按上游实际能力）`,
    })),
  });
  const template = { ...baseline,
    ...(nativeModels.find((x) => x.slug === "gpt-6-astra") || nativeModels[0] || templates[0]) };
  const models = nativeModels.map(entry => codexImageMetadata(entry, overrides[entry.slug]?.supportsImages));
  for (const p of providers.filter((p) => p.enabled))
    for (const m of p.models.filter((m) => m.enabled && m.wireApi !== "systemone")) {
      const nativeGPT =
        tail(m.model).startsWith("gpt") && m.wireApi === "openai-responses";
      const entry = {
        ...template,
        slug: codexModelId(p.id, m.model),
        display_name: p.name + " / " + m.displayName,
        description: `${p.name} · ${m.wireApi}`,
        visibility: "list",
        supported_in_api: true,
        priority: models.length + 100,
        experimental_supported_tools: [],
        supports_search_tool: false,
        available_access_programs: { cyber: [] },
        upgrade: null,
        model_messages: null,
        base_instructions: DEFAULT_CATALOG_INSTRUCTIONS,
      };
      if (!nativeGPT) {
        entry.tool_mode = "direct";
        entry.apply_patch_tool_type = null;
        entry.shell_type = "shell_command";
        entry.supports_parallel_tool_calls = false;
        entry.input_modalities = ["text"];
        entry.supports_reasoning_summaries = false;
        entry.support_verbosity = false;
        entry.supports_image_detail_original = false;
      }
      models.push(injectedMetadata(apply(entry, m), p, m, nativeModels));
    }
  return { models };
}
module.exports = {
  officialModel,
  EFFORTS,
  PROTOCOLS,
  THINKING_MODES,
  THINKING_RECTIFIERS,
  PROMPT_CACHE_MODES,
  REASONING_REPLAY_MODES,
  ANTHROPIC_BETA_MODES,
  normalizeExtraBody,
  normalizeStripFields,
  normalizeProtocolPaths,
  normalizeEffort,
  displayEffort,
  defaults,
  normalizeModel,
  normalizeProvider,
  parseImport,
  endpoint,
  makeCatalog,
  injectedMetadata,
  catalogInstructions,
  compatibleCatalogModel,
  codexProviderId,
  codexModelId,
};
