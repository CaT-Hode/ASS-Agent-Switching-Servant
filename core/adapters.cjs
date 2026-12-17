const crypto = require("node:crypto");
const { DEFAULT_OUTPUT_TOKENS } = require('./output-tokens.cjs');
function textOf(content) {
  return typeof content === "string"
    ? content
    : (content || [])
        .filter((c) => ["input_text", "output_text", "text"].includes(c.type))
        .map((c) => c.text || "")
        .join("\n");
}
function contentParts(content, kind) {
  if (typeof content === "string") return kind === "anthropic" ? [{ type: "text", text: content || " " }] : content;
  const parts = (content || []).map(c => {
    if (["input_text", "output_text", "text"].includes(c.type)) return { type: "text", text: c.text || " " };
    if (c.type === "input_image" && typeof c.image_url === "string") {
      if (kind !== "anthropic") return { type: "image_url", image_url: { url: c.image_url, ...(c.detail ? { detail: c.detail } : {}) } };
      const data = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(c.image_url);
      if (data) return { type: "image", source: { type: "base64", media_type: data[1], data: data[2] } };
      if (/^https?:\/\//.test(c.image_url)) return { type: "image", source: { type: "url", url: c.image_url } };
    }
    throw Object.assign(Error("该协议无法转换输入类型 " + c.type + "；请使用支持此能力的原生接口"), { status: 400 });
  });
  return kind !== "anthropic" && parts.every(c => c.type === "text") ? parts.map(c => c.text).join("\n") : parts;
}
function inputMessages(body, kind, replayReasoning) {
  const input =
    typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : body.input || [];
  const messages = [];
  const system = [body.instructions || ""];
  let pendingReasoning = "";
  const attachPendingReasoning = (message) => {
    if (pendingReasoning && message.role === "assistant") message.reasoning_content = pendingReasoning;
    pendingReasoning = "";
  };
  for (const i of input) {
    if (i.type === "reasoning") {
      if (replayReasoning && kind === "openai-chat")
        pendingReasoning += i.content.filter(part => part.type === "reasoning_text").map(part => part.text).join("");
      continue;
    }
    if (i.type === "function_call") {
      if (kind === "anthropic") {
        const message = {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: i.call_id,
              name: i.name,
              input: JSON.parse(i.arguments || "{}"),
            },
          ],
        };
        messages.push(message);
      } else {
        const message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: i.call_id,
              type: "function",
              function: { name: i.name, arguments: i.arguments || "{}" },
            },
          ],
        };
        attachPendingReasoning(message);
        messages.push(message);
      }
    } else if (i.type === "function_call_output") {
      pendingReasoning = "";
      if (kind === "anthropic")
        messages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: i.call_id,
              content:
                typeof i.output === "string"
                  ? i.output
                  : JSON.stringify(i.output),
            },
          ],
        });
      else
        messages.push({
          role: "tool",
          tool_call_id: i.call_id,
          content:
            typeof i.output === "string" ? i.output : JSON.stringify(i.output),
        });
    } else if (i.role) {
      if (["system", "developer"].includes(i.role)) {
        system.push(textOf(i.content));
        continue;
      }
      const message = {
        role: i.role === "assistant" ? "assistant" : "user",
        content: contentParts(i.content, kind),
      };
      attachPendingReasoning(message);
      messages.push(message);
    } else throw new Error(`该协议暂不支持输入类型 ${i.type || "unknown"}`);
  }
  if (kind === "anthropic") {
    const merged = [];
    for (const m of messages) {
      if (merged.at(-1)?.role === m.role)
        merged.at(-1).content.push(...m.content);
      else merged.push(m);
    }
    return { messages: merged, system: system.filter(Boolean).join("\n\n") };
  }
  // Parallel calls belong to one assistant turn, before all corresponding tool
  // results. Splitting them into assistant turns makes valid history invalid.
  const merged = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (message.role === "assistant" && previous?.role === "assistant") {
      if (Array.isArray(previous.content) || Array.isArray(message.content))
        previous.content = [previous.content, message.content].flatMap(v => Array.isArray(v) ? v : v ? [{ type: "text", text: v }] : []);
      else previous.content = [previous.content, message.content].filter(Boolean).join("\n") || null;
      if (message.tool_calls) previous.tool_calls = [...(previous.tool_calls || []), ...message.tool_calls];
      if (message.reasoning_content)
        previous.reasoning_content = (previous.reasoning_content || "") + message.reasoning_content;
    } else merged.push(message);
  }
  return {
    messages: [
      ...(system.some(Boolean)
        ? [{ role: "system", content: system.filter(Boolean).join("\n\n") }]
        : []),
      ...merged,
    ],
  };
}
const isNativeSearch = tool => ['web_search', 'web_search_preview'].includes(tool?.type);
function portableRequest(body, rejectedTypes) {
  // Responses search executes on its server, so it cannot become a client
  // function. Optional declarations may be omitted only with an explicit
  // capability notice; a forced search remains an error.
  const omit = rejectedTypes ? tool => rejectedTypes.has(tool?.type) : isNativeSearch;
  const omittedTools = [...new Set((body.tools || []).filter(omit).map(tool => tool.type))];
  if (!omittedTools.length) return { body, omittedTools };
  const tools = body.tools.filter(tool => !omit(tool));
  let choice = body.tool_choice;
  const allowed = choice?.type === 'allowed_tools' && Array.isArray(choice.tools)
    ? choice.tools.filter(tool => !omit(tool)) : null;
  const reduced = allowed && allowed.length !== choice.tools.length;
  if (omit(choice) || choice === 'required' && !tools.length || reduced && choice.mode === 'required' && !allowed.length)
    throw Object.assign(Error('该接入不支持原生网页搜索；请使用支持搜索的 Responses 接入，或取消强制搜索'), { status: 400 });
  if (reduced) choice = allowed.length ? { ...choice, tools: allowed } : 'none';
  const available = choice !== 'none' && tools.some(tool => isNativeSearch(tool) &&
    (!allowed || allowed.some(item => item.type === tool.type)));
  const notice = 'Native web search is unavailable on this connection. Continue with the available tools. If the task requires web research, explain this limitation; do not claim to have searched the web.';
  const instructions = available ? {} : { instructions: [body.instructions, notice].filter(Boolean).join('\n\n') };
  return { body: { ...body, tools, ...instructions, ...(reduced ? { tool_choice: choice } : {}) }, omittedTools };
}
// Scope portable function declarations without rewriting historical calls.
function selectFunctionTools(tools, choice) {
  if (choice === 'none') return { tools: [], choice };
  if (choice?.type === 'allowed_tools') {
    if (!Array.isArray(choice.tools) || !['auto', 'required'].includes(choice.mode))
      throw Object.assign(Error('允许调用的工具列表或模式无效'), { status: 400 });
    const names = new Set(choice.tools.filter(tool => tool?.type === 'function').map(tool => tool.name));
    const selected = tools.filter(tool => tool.type === 'function' && names.has(tool.name));
    if (choice.mode === 'required' && !selected.length)
      throw Object.assign(Error('没有可强制调用的工具'), { status: 400 });
    return { tools: selected, choice: selected.length ? choice.mode : 'none' };
  }
  if (choice === 'required' && !tools.length)
    throw Object.assign(Error('没有可强制调用的工具'), { status: 400 });
  if (choice && typeof choice === 'object' &&
      (choice.type !== 'function' || !tools.some(tool => tool.type === 'function' && tool.name === choice.name)))
    throw Object.assign(Error('指定的工具未声明或此接入不支持'), { status: 400 });
  return { tools, choice };
}
function convertRequest(body, model, protocol, { replayReasoning = false } = {}) {
  body = portableRequest(body).body;
  if (body.previous_response_id)
    throw new Error("跨协议请求需要完整历史，不支持 previous_response_id");
  const selection = selectFunctionTools(body.tools || [], body.tool_choice);
  const tools = selection.tools.map((t) => {
    if (t.type !== "function")
      throw Object.assign(new Error(
        `该协议不支持 ${t.type} 工具，请关闭原生工具或改用 Responses 模型`,
      ), { status: 400 });
    return protocol === "anthropic"
      ? {
          name: t.name,
          description: t.description || "",
          input_schema: t.parameters || { type: "object", properties: {} },
        }
      : {
          type: "function",
          function: {
            name: t.name,
            description: t.description || "",
            parameters: t.parameters || { type: "object", properties: {} },
          },
        };
  });
  const request = {
    model: body.model,
    ...inputMessages(body, protocol, replayReasoning),
    stream: true,
  };
  if (tools.length) request.tools = tools;
  for (const key of ["temperature", "top_p"]) if (body[key] !== undefined) request[key] = body[key];
  if (protocol === "anthropic") {
    request.max_tokens =
      body.max_output_tokens || model.maxOutputTokens || DEFAULT_OUTPUT_TOKENS;
    // Effort is forwarded, never silently downshifted. Compatibility is determined by the upstream.
    if (body.reasoning?.effort)
      request.output_config = { effort: body.reasoning.effort };
    if (selection.choice === "required")
      request.tool_choice = { type: "any" };
    else if (selection.choice?.name)
      request.tool_choice = { type: "tool", name: selection.choice.name };
    if (body.parallel_tool_calls === false && request.tools?.length)
      request.tool_choice = { ...(request.tool_choice || { type: "auto" }), disable_parallel_tool_use: true };
  } else {
    request.stream_options = { include_usage: true };
    if (typeof body.parallel_tool_calls === "boolean") request.parallel_tool_calls = body.parallel_tool_calls;
    if (body.reasoning?.effort)
      request.reasoning_effort = body.reasoning.effort;
    if (body.max_output_tokens) request.max_tokens = body.max_output_tokens;
    if (selection.choice)
      request.tool_choice =
        typeof selection.choice === "string"
          ? selection.choice
          : { type: "function", function: { name: selection.choice.name } };
  }
  const format = body.text?.format;
  if (format?.type === 'json_schema') {
    if (!format.schema || typeof format.schema !== 'object' || Array.isArray(format.schema))
      throw Object.assign(Error('结构化输出缺少有效 JSON schema'), { status: 400 });
    if (protocol === 'anthropic') request.output_config = { ...request.output_config,
      format: { type: 'json_schema', schema: format.schema } };
    else request.response_format = { type: 'json_schema', json_schema: {
      name: format.name || 'codex_output', schema: format.schema,
      ...(format.description !== undefined ? {description:format.description} : {}),
      ...(format.strict !== undefined ? {strict:format.strict} : {}),
    } };
  } else if (format?.type === 'json_object') {
    if (protocol === 'anthropic')
      throw Object.assign(Error('此协议需要 JSON schema，无法转换 json_object 输出格式'), {status:400});
    request.response_format = {type:'json_object'};
  } else if (format?.type && format.type !== 'text') {
    throw Object.assign(Error('此协议无法转换输出格式 ' + format.type), {status:400});
  }
  return request;
}
async function* sseMessages(stream, signal) {
  const reader = stream.getReader(), parser = new (require('./sse-parser.cjs').SseParser)();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      for (const frame of parser.feed(value, done, event => event.done || ['response.completed', 'response.incomplete', 'message_stop'].includes(event.type))) yield frame.event;
      if (done) break;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
class ResponseEvents {
  constructor(model) {
    this.seq = 0;
    this.response = {
      id: "resp_" + crypto.randomBytes(12).toString("hex"),
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "in_progress",
      model,
      output: [],
      usage: null,
    };
    this.items = new Map();
  }
  event(type, data = {}) {
    return { type, sequence_number: this.seq++, ...data };
  }
  usage(input, output, details, cached) {
    for (const [key, value] of Object.entries({ input_tokens: input, output_tokens: output }))
      if (Number.isFinite(value) && value >= 0) (this.response.usage ||= {})[key] = value;
    if (Number.isFinite(details?.reasoning_tokens) && details.reasoning_tokens >= 0)
      (this.response.usage ||= {}).output_tokens_details = { reasoning_tokens: details.reasoning_tokens };
    if (Number.isSafeInteger(cached) && cached >= 0)
      (this.response.usage ||= {}).input_tokens_details = { cached_tokens: cached };
  }
  start() {
    return [
      this.event("response.created", {
        response: { ...this.response, output: [] },
      }),
      this.event("response.in_progress", {
        response: { ...this.response, output: [] },
      }),
    ];
  }
  add(key, kind, info = {}) {
    if (this.items.has(key)) return [];
    const index = this.response.output.length;
    const item =
      kind === "tool"
        ? {
            type: "function_call",
            id: "fc_" + crypto.randomBytes(8).toString("hex"),
            call_id: info.id || "call_" + crypto.randomBytes(8).toString("hex"),
            name: info.name || "",
            arguments: "",
            status: "in_progress",
          }
        : kind === "reasoning"
        ? {
            type: "reasoning",
            id: "rs_" + crypto.randomBytes(8).toString("hex"),
            status: "in_progress",
            content: [{ type: "reasoning_text", text: "" }],
          }
        : {
            type: "message",
            id: "msg_" + crypto.randomBytes(8).toString("hex"),
            role: "assistant",
            status: "in_progress",
            content: [{ type: "output_text", text: "", annotations: [] }],
          };
    this.items.set(key, { item, index });
    this.response.output.push(item);
    const ev = [
      this.event("response.output_item.added", {
        output_index: index,
        item: structuredClone(item),
      }),
    ];
    if (kind === "text")
      ev.push(
        this.event("response.content_part.added", {
          item_id: item.id,
          output_index: index,
          content_index: 0,
          part: structuredClone(item.content[0]),
        }),
      );
    return ev;
  }
  delta(key, text) {
    const { item, index } = this.items.get(key);
    if (item.type === "function_call") {
      item.arguments += text;
      return this.event("response.function_call_arguments.delta", {
        item_id: item.id,
        output_index: index,
        delta: text,
      });
    }
    if (item.type === "reasoning") {
      item.content[0].text += text;
      return this.event("response.reasoning_text.delta", {
        item_id: item.id,
        output_index: index,
        content_index: 0,
        delta: text,
      });
    }
    item.content[0].text += text;
    return this.event("response.output_text.delta", {
      item_id: item.id,
      output_index: index,
      content_index: 0,
      delta: text,
    });
  }
  finish(incomplete = false) {
    if (incomplete && [...this.items.values()].some(v => v.item.type === 'function_call')) throw Error('上游工具调用未完整生成，未转发执行');
    const ev = [];
    for (const { item, index } of this.items.values()) {
      item.status = incomplete ? "incomplete" : "completed";
      if (item.type === "function_call")
        ev.push(
          this.event("response.function_call_arguments.done", {
            item_id: item.id,
            output_index: index,
            arguments: item.arguments,
          }),
        );
      else if (item.type === "reasoning")
        ev.push(
          this.event("response.reasoning_text.done", {
            item_id: item.id,
            output_index: index,
            content_index: 0,
            text: item.content[0].text,
          }),
        );
      else {
        ev.push(
          this.event("response.output_text.done", {
            item_id: item.id,
            output_index: index,
            content_index: 0,
            text: item.content[0].text,
          }),
        );
        ev.push(
          this.event("response.content_part.done", {
            item_id: item.id,
            output_index: index,
            content_index: 0,
            part: item.content[0],
          }),
        );
      }
      ev.push(
        this.event("response.output_item.done", { output_index: index, item }),
      );
    }
    this.response.status = incomplete ? "incomplete" : "completed";
    if (incomplete)
      this.response.incomplete_details = { reason: "max_output_tokens" };
    const usage = this.response.usage;
    if (Number.isFinite(usage?.input_tokens) && Number.isFinite(usage?.output_tokens))
      usage.total_tokens = usage.input_tokens + usage.output_tokens;
    ev.push(
      this.event(incomplete ? "response.incomplete" : "response.completed", {
        response: this.response,
      }),
    );
    return ev;
  }
}
async function* translateStream(stream, protocol, model, { includeReasoning = false } = {}) {
  const out = new ResponseEvents(model);
  yield* out.start();
  let ended = false,
    limited = false;
  for await (const data of sseMessages(stream)) {
    if (data.error || data.type === "error") throw new Error("上游流返回错误");
    if (data.choices?.some(c => c.delta?.refusal || c.finish_reason === 'content_filter')) throw Error('上游拒绝或过滤了请求，未作为正常完成转发');
    if (protocol === "anthropic") {
      if (data.type === "message_start")
        out.usage(data.message?.usage?.input_tokens, data.message?.usage?.output_tokens);
      if (data.type === "content_block_start") {
        const c = data.content_block;
        if (c.type === "tool_use") {
          yield* out.add(data.index, "tool", { id: c.id, name: c.name });
          if (c.input && Object.keys(c.input).length) yield out.delta(data.index, JSON.stringify(c.input));
        }
        else if (c.type === "text") {
          yield* out.add(data.index, "text");
          if (c.text) yield out.delta(data.index, c.text);
        }
      }
      if (data.type === "content_block_delta" && out.items.has(data.index)) {
        if (data.delta.type === "text_delta")
          yield out.delta(data.index, data.delta.text);
        if (data.delta.type === "input_json_delta")
          yield out.delta(data.index, data.delta.partial_json);
      }
      if (data.type === 'content_block_stop') {
        const item = out.items.get(data.index)?.item;
        if (item?.type === 'function_call' && !item.arguments) yield out.delta(data.index, '{}');
      }
      if (data.type === "message_delta") {
        out.usage(data.usage?.input_tokens, data.usage?.output_tokens);
        limited ||= anthropicLimited(data.delta?.stop_reason);
      }
      if (data.type === "message_stop") {
        ended = true;
        break;
      }
    } else {
      if (data.done) {
        ended = true;
        break;
      }
      if (data.usage) {
        out.usage(data.usage.prompt_tokens, data.usage.completion_tokens, data.usage.completion_tokens_details,
          data.usage.prompt_tokens_details?.cached_tokens ?? data.usage.prompt_cache_hit_tokens);
      }
      const c = data.choices?.[0],
        d = c?.delta;
      if (c?.finish_reason) {
        ended = true;
        limited = c.finish_reason === "length";
      }
      const reasoning = d?.reasoning_content ?? d?.reasoning;
      if (includeReasoning && typeof reasoning === "string" && reasoning) {
        yield* out.add("reasoning", "reasoning");
        yield out.delta("reasoning", reasoning);
      }
      if (d?.content) {
        yield* out.add("text", "text");
        yield out.delta("text", d.content);
      }
      for (const t of d?.tool_calls || []) {
        const key = "tool" + t.index;
        const existing = out.items.get(key)?.item;
        if (existing && t.function?.name && t.function.name !== existing.name) throw Error('上游分段工具名称无法安全识别，未转发执行');
        yield* out.add(key, "tool", { id: t.id, name: t.function?.name });
        if (t.function?.arguments) yield out.delta(key, t.function.arguments);
      }
    }
  }
  if (!ended) throw new Error("上游流提前断开，未收到结束事件");
  yield* out.finish(limited);
}
const anthropicLimited = reason => ['max_tokens', 'model_context_window_exceeded'].includes(reason);
// Native Responses already has semantic tool/reasoning events; only restore
// tool identities. Keep task-failure validation and require a terminal frame.
async function* nativeResponsesEvents(stream, signal) {
  let ended = false;
  for await (const event of sseMessages(stream, signal)) {
    yield event;
    if (['response.completed', 'response.incomplete'].includes(event.type)) {
      ended = true;
      break;
    }
  }
  if (!ended) throw Error('上游流提前断开，未收到结束事件');
}
module.exports = { convertRequest, selectFunctionTools, translateStream, sseMessages, anthropicLimited, nativeResponsesEvents, portableRequest, isNativeSearch };
