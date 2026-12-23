const { createHash } = require("node:crypto");
function customInput(args) {
  let parsed;
  try { parsed = JSON.parse(args); } catch { throw Error("上游自定义工具输入不是完整 JSON"); }
  if (typeof parsed.input !== "string") throw Error("上游自定义工具缺少 input 字符串");
  return parsed.input;
}
function hasArraySchema(schema) {
  return !!schema && typeof schema === 'object' &&
    (schema.type === 'array' || Array.isArray(schema.type) && schema.type.includes('array') || Object.values(schema).some(hasArraySchema));
}
function functionInput(args) {
  const input = customInput(args);
  let value;
  try { value = JSON.parse(input); } catch { throw Error('上游函数工具参数不是有效 JSON 对象'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('上游函数工具参数不是有效 JSON 对象');
  return input;
}
function requireClientSearch(item) {
  if (item.execution != null && item.execution !== 'client')
    throw Object.assign(Error('该协议仅支持由 Codex 客户端执行的工具发现'), { status: 400 });
}
function searchArguments(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw Error('上游工具发现参数不是完整 JSON'); }
  if (typeof value?.query !== 'string') throw Error('上游工具发现缺少 query 字符串');
  return value;
}
// Convert client-executed custom/namespace tools to JSON functions. The proxy
// never executes them; restore the exact client tool identity on the way back.
function toolBridge(body, { encodeArrayArguments = false, clientToolSearch = false, replayClientSearch = false } = {}) {
  const mapping = new Map(), names = new Map(), unqualified = new Map(), tools = [];
  const input = Array.isArray(body.input) ? body.input : null;
  const searchOutputs = new Map();
  let searchTool, searchName;
  const key = (namespace, name) => JSON.stringify([namespace || "", name]);
  const aliasKey = (name, custom) => JSON.stringify([name, custom]);
  const wireNameFor = (namespace, name, custom) => namespace || custom
    ? "ass_" + createHash("sha256").update(key(namespace, name)).digest("hex").slice(0, 32)
    : typeof name === 'string' && name.length > 64
      ? "ass_" + createHash("sha256").update(key("function", name)).digest("hex").slice(0, 32)
      : name;
  function add(tool, namespace, carried, expose = true) {
    if (tool.type === "namespace") {
      for (const nested of tool.tools || []) add(nested, namespace ? namespace + "." + tool.name : tool.name, carried, expose);
      return;
    }
    if (clientToolSearch && tool.type === 'tool_search') {
      requireClientSearch(tool);
      searchTool ??= tool;
      return;
    }
    if (!["custom", "function"].includes(tool.type)) { if (expose) tools.push(tool); return; }
    const original = { name: tool.name, ...(namespace ? { namespace } : {}), custom: tool.type === "custom" };
    if (!original.custom && encodeArrayArguments && hasArraySchema(tool.parameters)) original.jsonArguments = true;
    const wireName = wireNameFor(namespace, tool.name, original.custom);
    const identity = key(namespace, tool.name);
    const previous = mapping.get(wireName);
    if (previous && (!carried || names.get(identity) !== wireName || previous.custom !== original.custom))
      throw Object.assign(Error("重复工具定义"), { status: 400 });
    carried?.add(wireName);
    if (previous) return;
    mapping.set(wireName, original); names.set(identity, wireName);
    const alias = aliasKey(tool.name, original.custom);
    unqualified.set(alias, unqualified.has(alias) ? null : wireName);
    if (!expose) return;
    tools.push(original.custom || original.jsonArguments ? { type: "function", name: wireName,
      description: [tool.description, original.custom ? "Pass the complete raw tool input as the input string."
        : "Pass the complete JSON object of tool arguments as the input string. Arguments JSON schema: " + JSON.stringify(tool.parameters),
        tool.format?.syntax ? "Input syntax: " + tool.format.syntax : "", tool.format?.definition || ""].filter(Boolean).join("\n"),
      parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false },
      ...(original.jsonArguments && tool.strict !== undefined ? { strict: tool.strict } : {}) }
      : { ...tool, name: wireName });
  }
  for (const tool of body.tools || []) add(tool, tool.namespace);
  const translateSearchHistory = clientToolSearch || replayClientSearch;
  if (translateSearchHistory) {
    // Build the complete identity map before replaying earlier calls. Codex can
    // carry the same discovered tools in multiple input items across turns.
    for (const item of input || []) {
      if (!['additional_tools', 'tool_search_output'].includes(item.type)) continue;
      if (item.type === 'tool_search_output') requireClientSearch(item);
      const carried = new Set();
      for (const tool of item.tools || []) add(tool, tool.namespace, carried, clientToolSearch);
      if (item.type === 'tool_search_output') searchOutputs.set(item, [...carried]);
    }
    const occupied = new Set((input || []).filter(item => item.type === 'function_call' && !item.namespace).map(item => item.name));
    searchName = 'tool_search';
    for (let i = 1; mapping.has(searchName) || occupied.has(searchName); i++) searchName = `tool_search_${i}`;
    if (searchTool) tools.push({ type: 'function', name: searchName,
      description: searchTool.description || 'Search and load matching Codex tools for this task.',
      parameters: searchTool.parameters || { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'], additionalProperties: false } });
  }
  function convertSearchItem(item) {
    requireClientSearch(item);
    const call_id = item.call_id || item.id;
    if (typeof call_id !== 'string' || !call_id)
      throw Object.assign(Error('工具发现历史缺少调用标识'), { status: 400 });
    if (item.type === 'tool_search_output') return { type: 'function_call_output', call_id,
      output: JSON.stringify({ status: item.status || 'completed', tools: searchOutputs.get(item) }) };
    return { type: 'function_call', call_id, name: searchName,
      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) };
  }
  function convertItem(item) {
    if (translateSearchHistory && ['tool_search_call', 'tool_search_output'].includes(item.type)) return convertSearchItem(item);
    if (item.type === "custom_tool_call_output") return { ...item, type: "function_call_output" };
    if (!["function_call", "custom_tool_call"].includes(item.type)) return item;
    const custom = item.type === "custom_tool_call";
    if (custom && (typeof item.name !== 'string' || !item.name || typeof item.input !== 'string'))
      throw Object.assign(Error("自定义工具历史的名称或输入无效"), { status: 400 });
    let name = names.get(key(item.namespace, item.name));
    // Codex rollouts can omit namespace on stored calls. Rebind only when
    // exactly one currently declared tool has the same name and input kind.
    if (!name && !item.namespace) {
      name = unqualified.get(aliasKey(item.name, custom));
    }
    // Historical tools may no longer be declared (including deferred tools).
    // Translate their call/result pair without re-enabling an obsolete tool.
    name ||= wireNameFor(item.namespace, item.name, custom);
    const { namespace, input, ...rest } = item;
    return { ...rest, type: "function_call", name,
      arguments: custom ? JSON.stringify({ input }) : mapping.get(name)?.jsonArguments
        ? JSON.stringify({ input: item.arguments || '{}' }) : item.arguments };
  }
  function convertChoice(choice, inAllowedList = false) {
    if (!choice || typeof choice !== 'object') return choice;
    if (clientToolSearch && choice.type === 'tool_search')
      return searchTool && (choice.execution == null || choice.execution === 'client')
        ? { type: 'function', name: searchName } : choice;
    const identity = key(choice.namespace, choice.name);
    let name = names.get(identity);
    if (!clientToolSearch && !inAllowedList) return names.has(identity) ? { type: 'function', name } : choice;
    if (!['function', 'custom'].includes(choice.type)) return choice;
    const custom = choice.type === 'custom';
    if (mapping.get(name)?.custom !== custom)
      name = clientToolSearch && !choice.namespace ? unqualified.get(aliasKey(choice.name, custom)) : undefined;
    return name ? { type: 'function', name } : choice;
  }
  const choice = body.tool_choice;
  const toolChoice = choice?.type === 'allowed_tools' && Array.isArray(choice.tools)
    ? { ...choice, tools: choice.tools.map(item => convertChoice(item, true)) } : convertChoice(choice);
  if (clientToolSearch && choice?.type === 'tool_search' && toolChoice === choice)
    throw Object.assign(Error('当前请求未声明可用的客户端工具发现'), { status: 400 });
  const request = { ...body, ...(body.tools || (clientToolSearch && tools.length) ? { tools } : {}),
    ...(input ? { input: (clientToolSearch ? input.filter(item => item.type !== 'additional_tools') : input).map(convertItem) } : {}),
    ...(toolChoice !== choice ? { tool_choice: toolChoice } : {}) };
  const isSearchCall = value => !!searchTool && value?.type === 'function_call' && value.name === searchName;
  function item(value) {
    if (isSearchCall(value)) {
      const { name, arguments: args, ...rest } = value;
      return { ...rest, id: `tsc_${value.call_id}`, type: 'tool_search_call', execution: 'client',
        arguments: value.status === 'in_progress' ? {} : searchArguments(args) };
    }
    const original = value?.type === "function_call" && mapping.get(value.name);
    if (!original) return value;
    const { custom, jsonArguments, ...identity } = original;
    if (!custom && !jsonArguments) return { ...value, ...identity };
    const input = value.arguments ? (jsonArguments ? functionInput(value.arguments) : customInput(value.arguments)) : "";
    if (jsonArguments) return { ...value, ...identity, arguments: input };
    const { arguments: args, ...rest } = value;
    return { ...rest, ...identity, type: "custom_tool_call", input };
  }
  function response(value) {
    return { ...value, ...(Array.isArray(value.output) ? { output: value.output.map(item) } : {}) };
  }
  async function* restore(events) {
    const encoded = new Map(), argumentsById = new Map(), searchIds = new Set(); let sequence = 0;
    const output = event => ({ ...event, sequence_number: sequence++ });
    for await (const e of events) {
      if (e.type === 'response.output_item.added' && isSearchCall(e.item)) searchIds.add(e.item.id);
      if (searchIds.has(e.item_id) && ['response.function_call_arguments.delta', 'response.function_call_arguments.done'].includes(e.type)) continue;
      const original = e.type === 'response.output_item.added' && mapping.get(e.item?.name);
      if (original && (original.custom || original.jsonArguments)) encoded.set(e.item.id, original);
      if (encoded.has(e.item_id) && e.type === "response.function_call_arguments.delta") {
        argumentsById.set(e.item_id, (argumentsById.get(e.item_id) || "") + e.delta); continue;
      }
      if (encoded.has(e.item_id) && e.type === "response.function_call_arguments.done") {
        const raw = e.arguments || argumentsById.get(e.item_id) || "{}";
        const jsonArguments = encoded.get(e.item_id).jsonArguments;
        const input = jsonArguments ? functionInput(raw) : customInput(raw);
        const { arguments: args, ...rest } = e;
        yield output({ ...rest, type: jsonArguments ? 'response.function_call_arguments.delta' : "response.custom_tool_call_input.delta", delta: input });
        yield output({ ...rest, ...(jsonArguments ? { arguments: input } : { type: 'response.custom_tool_call_input.done', input }) }); continue;
      }
      yield output({ ...e, ...(e.item ? { item: item(e.item) } : {}),
        ...(e.response ? { response: response(e.response) } : {}) });
    }
  }
  return { request, restore, response };
}
module.exports = { toolBridge };
