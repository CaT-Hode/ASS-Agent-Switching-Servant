// Codex's custom/namespace tools can require adaptation on Responses APIs.
// Automatic detection uses service identity; explicit choices belong to the
// client's injection draft, never the shared supplier model configuration.
const TOOL_MODES = ['auto', 'compatible', 'native'];
function validToolRef(ref) {
  try {
    const value = JSON.parse(ref);
    return Array.isArray(value) && value.length === 2 && value[0] !== 'official' &&
      value.every(s => typeof s === 'string' && s.length > 0 && s.length <= 250 && !/[\x00-\x1f\x7f]/.test(s)) &&
      JSON.stringify(value) === ref;
  } catch { return false; }
}
function validToolModes(modes) {
  return modes && typeof modes === 'object' && !Array.isArray(modes) &&
    Object.keys(modes).length <= 5000 && Object.entries(modes).every(([ref, mode]) =>
      validToolRef(ref) && TOOL_MODES.includes(mode));
}
function nativeDeepSeek(provider) {
  try {
    const url = new URL(provider?.baseUrl);
    return url.origin === 'https://api.deepseek.com' && !url.username && !url.password &&
      !url.search && !url.hash && ['', '/v1', '/beta'].includes(url.pathname.replace(/\/$/, ''));
  } catch { return false; }
}

function compatibleResponsesTools(provider, model) {
  if (model?.codexToolMode === 'native') return false;
  return model?.codexToolMode === 'compatible' || nativeDeepSeek(provider);
}
function needsResponsesToolBridge(provider, body, model) {
  const hasLongFlattenedName = value => {
    if (!value || typeof value !== 'object') return false;
    if (['function', 'custom'].includes(value.type) &&
        typeof value.name === 'string' && value.name.length > 64) return true;
    return value.type === 'namespace' && Array.isArray(value.tools) &&
      value.tools.some(hasLongFlattenedName);
  };
  const longDeclaration = Array.isArray(body.tools) && body.tools.some(hasLongFlattenedName);
  const longHistory = Array.isArray(body.input) && body.input.some(item =>
    ['function_call', 'custom_tool_call'].includes(item?.type) &&
    typeof item.name === 'string' && item.name.length > 64);
  return longDeclaration || longHistory || compatibleResponsesTools(provider, model) && (
    (body.tools || []).some(t => ['namespace', 'custom'].includes(t.type) || t.namespace) ||
    Array.isArray(body.input) && body.input.some(i => i?.namespace || ['custom_tool_call', 'custom_tool_call_output'].includes(i?.type))
  );
}

function codexImageMetadata(entry, enabled) {
  if (typeof enabled !== 'boolean') return entry;
  const input = entry.input_modalities || ['text'];
  if (input.includes('image') === enabled) return entry;
  return { ...entry, input_modalities: enabled ? [...input, 'image'] : input.filter(value => value !== 'image') };
}

function codexApiMetadata(entry, provider, model) {
  // This HTTP gateway can pass through accepted extensions on existing
  // requests. Fresh API sessions use ordinary Responses reasoning and context
  // unless a feature is implemented by the selected adapter.
  const portable = { ...codexImageMetadata(entry, model?.supportsImages), use_responses_lite: false, prefer_websockets: false,
    supports_reasoning_effort_updates: false, supports_experimental_context: false,
    supports_search_tool: false, service_tiers: [], additional_speed_tiers: [] };
  delete portable.default_service_tier;
  delete portable.comp_hash;
  if (model?.wireApi === 'openai-chat' && model.codexToolSearch === true)
    return { ...portable, supports_search_tool: true, tool_mode: 'direct' };
  if (model?.wireApi !== 'openai-responses' || !compatibleResponsesTools(provider, model)) return portable;
  const compatible = { ...portable, tool_mode: null,
    apply_patch_tool_type: 'freeform', shell_type: 'shell_command' };
  if (!nativeDeepSeek(provider)) return compatible;
  // Tool-protocol fields from DeepSeek's official Codex integration catalog.
  // Preserve the user's model ID, context size, effort and default selection.
  return { ...compatible,
    supports_parallel_tool_calls: true, supports_reasoning_summaries: true,
    reasoning_summary_format: 'experimental', default_reasoning_summary: 'none',
    support_verbosity: true, default_verbosity: 'low' };
}

module.exports = { TOOL_MODES, validToolRef, validToolModes, nativeDeepSeek, needsResponsesToolBridge, codexApiMetadata, codexImageMetadata };
