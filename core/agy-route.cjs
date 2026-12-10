const crypto = require("node:crypto");
const { RequestMetrics } = require("./request-metrics.cjs");
const { authorized } = require("./harness-route.cjs");
const { readJSON } = require("./request-body.cjs");
const { write } = require("./stream-write.cjs");
const { protocolEndpoint, providerSessionHeaders } = require("./provider-transport.cjs");
const { forwardErrorBody, summarizeUpstreamError, redact, upstreamRequestId } = require("./http-passthrough.cjs");
const { requestFailure } = require('./diagnostic-failure.cjs');
const { agyGatewayModels, resolveAgyModel, resolveAgyRoute } = require("./agy-injection.cjs");
const { geminiError, geminiRequest, geminiEvents, geminiJSON } = require("./gemini-adapter.cjs");
const {
  openaiError,
  chatUpstreamRequest,
  chatCompletionEvents,
  chatCompletionJSON,
} = require("./agy-chat-adapter.cjs");

function geminiModelEntry(item) {
  return {
    name: `models/${item.id}`,
    displayName: item.displayLabel || item.label,
    description: `${item.providerName} · ${item.model} (${item.protocol})`,
    inputTokenLimit: item.contextWindow,
    outputTokenLimit: item.maxOutputTokens,
    ...(item.thinking ? { thinking: true } : {}),
    supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
  };
}

function openaiModelEntry(item) {
  return {
    id: item.id,
    object: "model",
    created: 1700000000,
    owned_by: item.providerName,
    context_window: item.contextWindow,
    max_output_tokens: item.maxOutputTokens,
  };
}

function isOpenAiChatPath(pathname) {
  return pathname === "/v1/chat/completions" || pathname === "/chat/completions";
}

function isOpenAiModelsPath(pathname) {
  return pathname === "/v1/models";
}

function isGeminiModelsListPath(pathname) {
  return pathname === "/v1beta/models" || pathname === "/models" || pathname === "/v1/beta/models";
}

function matchGeminiSingleModelPath(pathname) {
  const m = /^(?:\/v1beta)?\/models\/([^/:]+)$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

async function runAgyUpstream(router, req, res, { prepare, send, formatError, secrets, operation }) {
  const began = Date.now(), requestId = crypto.randomUUID();
  const controller = new AbortController(), { signal } = controller;
  const metrics = new RequestMetrics({ began });
  let timer, route, upstreamId, upstreamFailure;
  let httpStatus = null, failureLayer = "local";

  const armTimeout = () => {
    if (timer) {
      timer.refresh();
      return;
    }
    timer = setTimeout(() => controller.abort(Object.assign(
      Error("上游连续 5 分钟未返回数据，请重试"),
      { name: "TimeoutError", code: "upstream_idle_timeout", status: 504 },
    )), 300000);
  };

  function log(status, problem, ms = Date.now() - began, snapshot = metrics.snapshot()) {
    router.log({
      time: new Date().toISOString(),
      source: route?.provider.name || (operation ? "Antigravity MCP" : "Antigravity"),
      model: route?.model.model || "",
      status, ms, ok: !problem, httpStatus,
      httpOk: httpStatus !== null && httpStatus >= 200 && httpStatus < 300,
      taskOk: !problem,
      ...(problem ? { error: problem.message, failure: problem.failure } : {}),
      requestId, upstreamRequestId: upstreamId, client: "antigravity",
      ...(operation ? { operation } : {}),
      protocol: route?.model.wireApi,
      providerId: route?.provider.id,
      startedAt: new Date(began).toISOString(),
      ...snapshot,
    });
  }

  try {
    route = await prepare();
    if (!route) return; // A discovery request already sent its model list.
    const { provider, model, stream, passthrough } = route;
    const protocol = model.wireApi;
    secrets.push(provider.apiKey);
    const pending = router.requests.get(req);
    router.monitorRequest(req, {
      requestId, model: model.model, source: provider.name, protocol, providerId: provider.id,
      ...(operation ? { operation } : {}),
    }, metrics);

    const body = route.upstreamBody();
    const headers = {
      ...provider.extraHeaders,
      ...(!operation ? providerSessionHeaders(provider, req.headers) : {}),
      "content-type": "application/json",
      accept: passthrough && !stream ? "application/json" : "text/event-stream",
    };
    if (protocol === "anthropic") {
      headers["x-api-key"] = provider.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else headers.authorization = "Bearer " + provider.apiKey;

    router.active++;
    router.controllers.add(controller);
    armTimeout();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    const url = protocolEndpoint(provider, protocol);
    failureLayer = "network";
    const sendRequest = requestBody => router.fetch(url, {
      method: "POST", headers, body: JSON.stringify(requestBody), signal, redirect: "error", credentials: "omit",
    }, provider.network);
    const { response: upstream, sample: compatibilityError } = await router.protocolCompatibility.send(
      body, sendRequest, { provider, url, protocol, signal },
    );
    armTimeout();
    const response = metrics.observe(upstream, signal, armTimeout);
    httpStatus = response.status;
    failureLayer = "upstream";
    upstreamId = upstreamRequestId(response.headers, secrets);
    if (pending?.monitor) Object.assign(pending.monitor, { httpStatus, upstreamRequestId: upstreamId });
    if (!response.ok) {
      const sample = compatibilityError ?? await forwardErrorBody(response, () => {}, secrets);
      const summary = summarizeUpstreamError(sample, response.status, response.headers.get("content-type"), secrets);
      upstreamFailure = summary.diagnostic;
      throw Object.assign(Error(summary.message), { status: response.status, code: "upstream_http_error" });
    }
    if (stream || !passthrough) failureLayer = "stream";
    await send({ route, response, signal, requestId, metrics, began, log });
  } catch (error) {
    if (signal.reason?.name === "TimeoutError") error = signal.reason;
    const problem = upstreamFailure || metrics.taskFailure || requestFailure(error, { httpStatus, layer: failureLayer, signal });
    const status = error.status || 502;
    const message = redact(signal.aborted && error.name !== "TimeoutError" ? "请求已取消"
      : error instanceof SyntaxError ? "请求或上游流中的 JSON 数据无效" : error.message, secrets);

    if (operation) log(status, problem);
    if (!res.headersSent) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(formatError(status, message, error.code)));
    } else if (!operation && !res.destroyed && !res.writableEnded) {
      res.write("data: " + JSON.stringify(formatError(status, message, error.code)) + "\n\n");
      res.end();
    }
    if (!operation) log(status, problem);
  } finally {
    controller.abort();
    clearTimeout(timer);
    if (router.controllers.delete(controller)) router.active--;
  }
}

async function prepareAntigravity(router, req, res, pathname, credential) {
  const state = router.getState("antigravity") || {};
  if (!authorized(credential, state.localToken || router.clientToken)) {
    throw Object.assign(Error("Antigravity 路由凭据无效，请从 ASS 重新启动 agy 模型终端"), { status: 401 });
  }
  if (req.method === "GET") {
    const catalog = agyGatewayModels(state.providers || [], state.capabilities || {}, state.defaultModel || null);
    let payload;
    if (isGeminiModelsListPath(pathname)) payload = { models: catalog.map(geminiModelEntry) };
    else if (isOpenAiModelsPath(pathname)) payload = { object: "list", data: catalog.map(openaiModelEntry) };
    else {
      const singleId = matchGeminiSingleModelPath(pathname);
      if (!singleId) throw Object.assign(Error("未知 Antigravity GET 路由"), { status: 404 });
      const item = catalog.find(({ id, baseRouteId }) => id === singleId || baseRouteId === singleId);
      if (!item) throw Object.assign(Error("模型 " + singleId + " 未启用或不存在"), { status: 404 });
      payload = geminiModelEntry(item);
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
    return null;
  }
  if (req.method !== "POST") throw Object.assign(Error("仅支持 GET / POST"), { status: 405 });

  const body = await readJSON(req);
  const chatWire = isOpenAiChatPath(pathname);
  const route = chatWire
    ? { ...resolveAgyModel(body?.model, state), stream: body?.stream !== false }
    : resolveAgyRoute(req.url, state);
  const { model, effort } = route, protocol = model.wireApi;
  return { ...route, chatWire, passthrough: chatWire && protocol === "openai-chat",
    upstreamBody: () => (chatWire ? chatUpstreamRequest : geminiRequest)(body, model, protocol, effort || null) };
}

async function sendAntigravity(res, { route, response, signal, requestId, metrics, log }) {
  const { provider, model, stream, chatWire, passthrough } = route;
  const format = stream ? "text/event-stream" : "application/json";
  const headers = {
    "content-type": (passthrough && response.headers.get("content-type")) || format,
    ...(stream ? { "cache-control": "no-cache" } : {}),
    "x-ass-provider": provider.id, "x-ass-request-id": requestId,
  };
  const events = passthrough ? response.body : (chatWire ? chatCompletionEvents : geminiEvents)(
    response.body, model.wireApi, model.model, signal,
  );
  if (passthrough || stream) {
    res.writeHead(200, headers);
    if (stream) res.flushHeaders();
    if (events) for await (const chunk of events) await write(res, passthrough ? chunk : "data: " + JSON.stringify(chunk) + "\n\n");
    if (chatWire && !passthrough) await write(res, "data: [DONE]\n\n");
  } else {
    const payload = await (chatWire ? chatCompletionJSON : geminiJSON)(events);
    res.writeHead(200, headers);
    await write(res, JSON.stringify(payload));
  }
  res.end();
  log(response.status, metrics.taskFailure);
}

function forwardAntigravity(router, req, res) {
  const pathname = String(req.url || "").split("?")[0];
  const openaiMode = isOpenAiChatPath(pathname) || isOpenAiModelsPath(pathname);
  const credential = String(req.headers["x-goog-api-key"] || req.headers.authorization?.replace(/^Bearer\s+/i, "") || "");
  return runAgyUpstream(router, req, res, {
    secrets: [credential, router.clientToken].filter(Boolean),
    prepare: () => prepareAntigravity(router, req, res, pathname, credential),
    send: (context) => sendAntigravity(res, context),
    formatError: (status, message, code) =>
      openaiMode ? openaiError(status, message, code) : geminiError(status, message),
  });
}

module.exports = { forwardAntigravity, runAgyUpstream };
