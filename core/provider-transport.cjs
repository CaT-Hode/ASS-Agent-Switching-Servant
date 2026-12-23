const { endpoint } = require("./models.cjs");
const SAFE_ANTHROPIC_BETA_PATTERN = /^(?:prompt-caching|extended-thinking|interleaved-thinking|adaptive-thinking|output-128k|token-efficient-tools|fine-grained-tool-streaming|context-1m|effort|structured-outputs|pdfs)(?:-|$)/i;
const PRIVATE_CLAUDE_CODE_BETA_PATTERN = /^(?:claude-code|oauth|fast-mode|web-fetch|mcp-client)(?:-|$)/i;

function customProtocolUrl(provider, protocol, suffix = "") {
  const custom = provider?.protocolPaths?.[protocol];
  if (typeof custom !== "string" || !custom.trim()) return null;
  const trimmed = custom.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, "") + suffix;
  if (trimmed.startsWith("/")) {
    const base = new URL(provider.baseUrl);
    return base.origin + trimmed.replace(/\/+$/, "") + suffix;
  }
  return null;
}
function messagesTransport(provider, model) {
  const customAnthropic = model.wireApi === "anthropic" ? customProtocolUrl(provider, "anthropic") : null;
  if (customAnthropic) return { protocol: "anthropic", url: customAnthropic, adapted: false };
  const customWire = customProtocolUrl(provider, model.wireApi);
  if (customWire) return { protocol: model.wireApi, url: customWire, adapted: model.wireApi !== "anthropic" };
  const url = new URL(provider.baseUrl);
  if (url.protocol === "https:" && url.hostname === "api.deepseek.com" &&
      !url.port && ["", "/v1", "/beta"].includes(url.pathname.replace(/\/$/, "")))
    return { protocol: "anthropic", url: "https://api.deepseek.com/anthropic/v1/messages", adapted: false };
  // MIFY exposes Messages on a separate base path from its OpenAI-compatible API.
  if (model.wireApi === "anthropic" && ["https://api.llm.mioffice.cn", "https://model.mify.ai.srv"].includes(url.origin) &&
      ["", "/v1"].includes(url.pathname.replace(/\/$/, "")))
    return { protocol: "anthropic", url: url.origin + "/anthropic/v1/messages", adapted: false };
  return { protocol: model.wireApi, url: endpoint(provider.baseUrl, model.wireApi), adapted: model.wireApi !== "anthropic" };
}
function protocolEndpoint(provider, protocol, suffix = "", model) {
  const configured = protocol === "systemone" && model?.requestPath
    ? { ...provider, protocolPaths: { systemone: model.requestPath } } : provider;
  const custom = customProtocolUrl(configured, protocol, suffix);
  if (custom) return custom;
  return protocol === "anthropic" ? messagesTransport(provider, { wireApi: "anthropic" }).url + suffix
    : endpoint(provider.baseUrl, protocol, suffix);
}
function filterAnthropicBetaHeader(headerValue, provider) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return undefined;
  const mode = provider?.anthropicBetaMode || "auto";
  if (mode === "strip") return undefined;
  if (mode === "passthrough") return headerValue.trim();
  let host = "";
  try { host = new URL(provider?.baseUrl || "").hostname.toLowerCase(); } catch {}
  if (mode === "auto" && host === "api.anthropic.com") return headerValue.trim();
  const flags = headerValue.split(",").map((s) => s.trim()).filter(Boolean);
  const kept = mode === "safe-only"
    ? flags.filter((flag) => SAFE_ANTHROPIC_BETA_PATTERN.test(flag))
    : flags.filter((flag) => !PRIVATE_CLAUDE_CODE_BETA_PATTERN.test(flag));
  return kept.length ? kept.join(",") : undefined;
}
function providerSessionHeaders(provider, incoming = {}) {
  if (new URL(provider.baseUrl).hostname !== "opencode.ai") return {};
  const headers = { "user-agent": incoming["user-agent"] || "ASS/agent-router" };
  for (const key of ["session_id", "conversation_id", "x-session-id", "x-opencode-session", "x-claude-code-session-id"])
    if (typeof incoming[key] === "string" && incoming[key].length <= 512 && !/[\r\n]/.test(incoming[key])) headers[key] = incoming[key];
  headers["x-opencode-session"] ||= headers.session_id || headers["x-session-id"] || headers["x-claude-code-session-id"] || headers.conversation_id;
  if (!headers["x-opencode-session"]) delete headers["x-opencode-session"];
  return headers;
}
module.exports = { messagesTransport, providerSessionHeaders, protocolEndpoint, filterAnthropicBetaHeader, customProtocolUrl };
