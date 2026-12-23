const http = require("node:http");
const { endpoint, normalizeEffort, codexProviderId } = require("./models.cjs");
const { convertRequest, translateStream, nativeResponsesEvents, portableRequest, isNativeSearch } = require("./adapters.cjs");
const { SseMonitor } = require("./sse-monitor.cjs");
const { RequestMetrics } = require('./request-metrics.cjs');
const { readTaskJSON } = require('./task-outcome.cjs');
const { forwardHarness, authorized, decisionPath } = require("./harness-route.cjs");
const { forwardAntigravity } = require("./agy-route.cjs");
const { providerSessionHeaders, protocolEndpoint, filterAnthropicBetaHeader } = require("./provider-transport.cjs");
const crypto = require("node:crypto");
const { toolBridge } = require("./tool-bridge.cjs");
const { needsResponsesToolBridge, nativeDeepSeek } = require('./deepseek-compat.cjs');
const { readJSON, readBytes } = require("./request-body.cjs");
const { write } = require("./stream-write.cjs");
const { ids: clientIds } = require("./client-registry.cjs");
const { officialCodexHistory, sendWithEncryptedHistoryFallback } = require("./response-history.cjs");
const { officialApiService } = require('./client-policy.cjs');
const { plaintextCollaborationEvent, plaintextCollaborationResponse } = require('./codex-collaboration.cjs');
const { withOutputLimit } = require('./output-tokens.cjs');
const { woyaoGemini, mifyTeamGemini } = require('./gemini-compat.cjs');
const { diagnosticError, requestFailure, responseFailure, errorSample } = require('./diagnostic-failure.cjs');
const { CodexCompaction, requested: compactionRequested } = require('./codex-compaction.cjs');
const { CodexReasoning } = require('./codex-reasoning.cjs');
const { ProtocolCompatibility, withoutInputItem, applyBodyOverrides } = require('./protocol-compat.cjs');
const { officialRequestHeaders, upstreamResponseHeaders, upstreamRequestId,
  summarizeUpstreamError, forwardErrorBody, redact, codexBootstrapRequest, codexImagesRequest, codexWorkspaceRequest,
  isCodexUsageRequest, isCodexUsagePushSubscription, softenCodexRateLimitHeaders, unlockCodexThirdPartyUsage } = require('./http-passthrough.cjs');
// The stable OpenAI provider can use native ChatGPT/API credentials or an ASS
// local fallback. They authenticate this loopback client only; injected model
// requests always use the selected supplier's own upstream credentials.
function looksLikeNativeGrant(value) {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
}
function accountlessCredentialError(credential) {
  if (looksLikeNativeGrant(credential))
    return "无账号模式：此对话保留了旧的 Codex 登录接入，请在 Codex 中新建对话后继续";
  if (/^[a-f0-9]{64}$/i.test(credential))
    return "无账号模式：本机接入凭据已变化，请重新打开 Codex 加载当前配置";
  return "无账号模式已启用，请重新启动客户端加载本机接入凭据";
}
function rejectedSearchType(sample, message, tools) {
  for (const prose of [message, sample]) {
    const suffix = /^\s*(?:tool(?: type)?\s+)?(['"]?)(web_search(?:_preview)?)\1\s+(?:is\s+)?(?:not supported|unsupported)\b/i.exec(prose);
    const prefix = /^\s*unsupported tool(?: type)?[:\s]+(['"]?)(web_search(?:_preview)?)\1(?=\s|[.!]?(?:\s|$))/i.exec(prose);
    const type = (suffix?.[2] || prefix?.[2])?.toLowerCase();
    if (type && tools.some(tool => tool?.type === type)) return type;
  }
  // Validation must target the tool's type field, not one of its options.
  let value;
  try { value = JSON.parse(sample); } catch { return; }
  const param = /^tools\[(\d+)\]\.type$/.exec(value?.error?.param);
  const unsupported = /^Unsupported value:\s*['"](web_search(?:_preview)?)['"]/i.exec(value?.error?.message);
  if (param && unsupported && tools[Number(param[1])]?.type === unsupported[1]) return unsupported[1];
  if (!Array.isArray(value?.detail)) return;
  for (const error of value.detail) {
    if (error?.type !== 'literal_error' || !Array.isArray(error.loc)) continue;
    const [field, index, property] = error.loc.slice(-3);
    const tool = tools[index];
    if (field === 'tools' && property === 'type' && Number.isInteger(index) &&
        isNativeSearch(tool) && error.input === tool.type) return tool.type;
  }
}
function routeFor(body, state, suffix = "") {
  if (typeof body.model !== "string" || !body.model)
    throw Object.assign(new Error("请求缺少 model"), { status: 400 });
  const split = body.model.indexOf("::");
  if (split < 0)
    return {
      source: "OpenAI 官方",
      url: "https://chatgpt.com/backend-api/codex/responses" + suffix,
      protocol: "openai-responses",
      network: "system",
      body: officialCodexHistory(body),
      official: true,
    };
  const namespace = body.model.slice(0, split);
  const candidates = state.providers.filter((p) => p.enabled && codexProviderId(p.id) === namespace);
  if (candidates.length > 1) throw Object.assign(new Error("模型路由标识冲突，请检查供应商配置"), { status: 409 });
  const p = candidates[0];
  const m = p?.models.find(
    (m) => m.model === body.model.slice(split + 2) && m.enabled,
  );
  if (!m)
    throw Object.assign(
      new Error("供应商或模型未启用；请在 ASS 检查配置"),
      { status: 404 },
    );
  if (!p.apiKey)
    throw Object.assign(new Error("供应商缺少 API Key"), { status: 401 });
  if (m.wireApi === "systemone")
    throw Object.assign(Error("请使用 /v1/systemone 调用决策模型"), { status: 400 });
  if (suffix && m.wireApi !== "openai-responses")
    throw Object.assign(
      new Error("该协议不支持服务端 compact，请使用完整历史或客户端压缩"),
      { status: 400 },
    );
  const updated = { ...(suffix ? body : withOutputLimit(body, m, 'openai-responses')), model: m.model };
  const historyEffort = Array.isArray(updated.input)
    ? updated.input.findLast(item => item?.type === 'configuration_update')?.reasoning?.effort : undefined;
  updated.reasoning = { ...updated.reasoning, effort: normalizeEffort(updated.reasoning?.effort || historyEffort || m.defaultEffort) };
  return {
    source: p.name,
    url: protocolEndpoint(p, m.wireApi, suffix),
    protocol: m.wireApi,
    network: p.network,
    provider: p,
    model: m,
    body: updated,
    official: false,
  };
}
class Router {
  constructor({
    getState,
    getDecisionProviders,
    fetchUpstream,
    log = () => {},
    allowClient = () => true,
    onActivity = () => {},
    getOfficialAuth,
    getNativeCredential,
    compactionCrypto,
    onAgyEvent,
    onAgyMcp,
  }) {
    this.getState = getState;
    this.getDecisionProviders = getDecisionProviders;
    this.fetch = fetchUpstream;
    this.log = log;
    this.allowClient = allowClient;
    this.onActivity = onActivity;
    this.getOfficialAuth = getOfficialAuth;
    this.getNativeCredential = getNativeCredential;
    this.onAgyEvent = onAgyEvent;
    this.onAgyMcp = onAgyMcp;
    this.compaction = new CodexCompaction(compactionCrypto);
    this.reasoning = new CodexReasoning(compactionCrypto);
    this.protocolCompatibility = new ProtocolCompatibility();
    this.searchRejections = new Map();
    this.requests = new Map();
    this.server = null;
    this.controllers = new Set();
    this.active = 0;
    this.port = 25819;
    this.clientToken = crypto.randomBytes(32).toString("hex");
  }
  async start(port = this.port) {
    if (this.starting) return this.starting;
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw Error("无效本机端口");
    if (!this.server) this.port = port;
    if (this.server) return;
    const server = http.createServer((q, s) => this.handle(q, s));
    // Retained built-in OpenAI sessions enable WS independently of our custom
    // provider. Codex explicitly treats 426 as HTTP/SSE fallback (not 405).
    // Never upgrade or forward auth during this transport negotiation.
    server.on("upgrade", (req, socket) => {
      const local = !req.headers.origin && req.headers["sec-fetch-site"] !== "cross-site" &&
        [`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host);
      const route = req.url === "/clients/ASS/v1/responses";
      const status = !local ? "403 Forbidden" : !route ? "404 Not Found" :
        !this.allowClient("codex") ? "503 Service Unavailable" : "426 Upgrade Required";
      socket.on("error", () => {});
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    server.requestTimeout = 300000;
    server.headersTimeout = 60000;
    this.starting = new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", resolve);
    })
      .then(() => {
        this.server = server;
        this.port = server.address().port;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }
  async stop() {
    if (this.starting) await this.starting.catch(() => {});
    if (!this.server) return;
    for (const c of this.controllers) c.abort();
    const s = this.server;
    this.server = null;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  clientActive(id) {
    return [...this.requests.values()].filter((r) => !id || r.client === id)
      .length;
  }
  monitorRequest(req, details, metrics) {
    const pending = this.requests.get(req);
    if (pending) pending.monitor = { ...details, startedAt: new Date(metrics.began).toISOString(), metrics };
    this.onActivity();
  }
  monitorSnapshot() {
    return [...this.requests.values()].flatMap(pending => {
      const record = pending.monitor;
      if (!record || pending.controller.signal.aborted) return [];
      const { metrics, ...details } = record;
      return [{ ...details, time: record.startedAt, client: pending.client, inProgress: true,
        phase: metrics.first !== null ? 'streaming' : record.httpStatus ? 'waiting-output' : 'waiting-upstream',
        ms: Math.max(0, Date.now() - metrics.began), ...metrics.snapshot({ live: true }) }];
    });
  }
  async cancelClient(id) {
    if (!clientIds("route").includes(id)) throw Error("无效的请求终止范围");
    // The caller blocks new admissions first. Never abort another client's or
    // a diagnostic request when restarting one desktop.
    for (const [req, pending] of this.requests) if (pending.client === id) {
      pending.controller.abort();
      pending.res.destroy();
      req.destroy();
    }
    const deadline = Date.now() + 2000;
    while (this.clientActive(id) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (this.clientActive(id)) throw Error("客户端请求尚未结束，未继续切换配置");
  }
  // Read-only credential snapshot for request authentication. Never refreshes:
  // the native client owns rotation and a refresh here would race its writes.
  nativeCredential() {
    try { return String(this.getNativeCredential?.() || ""); } catch { return ""; }
  }
  authorizeLocal(client, state, credential) {
    if (client === 'pi' && authorized(credential, state?.piLocalToken)) return true;
    if (!state?.accountless) return authorized(credential, this.clientToken);
    if (authorized(credential, state.localToken)) return true;
    return client === "codex" && authorized(credential, this.nativeCredential());
  }
  async handle(req, res) {
    const began = Date.now();
    const metrics = new RequestMetrics({ began });
    let requestedModel = '';
    let route;
    let client;
    const controller = new AbortController();
    let timer;
    const armTimeout = (idle = false) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(Object.assign(
        new Error(idle ? '上游连续 5 分钟未返回数据，请重试' : '上游请求超过 5 分钟，请重试'),
        { name: 'TimeoutError', code: idle ? 'upstream_idle_timeout' : 'upstream_timeout', status: 504 },
      )), 300000);
    };
    let httpStatus = null;
    let upstreamId, upstreamFailure;
    let failureLayer = 'local';
    let forwardingError = false;
    let compacting = false, compactOperation = false;
    let omittedTools = [];
    const requestId = crypto.randomUUID();
    const secrets = [req.headers.authorization?.replace(/^Bearer\s+/i, '')].filter(Boolean);
    try {
      const workspaceRelay = req.assWorkspaceRelay === true && req.socket.encrypted === true;
      const localPort = workspaceRelay ? req.socket.localPort : this.port;
      const expected = `127.0.0.1:${localPort}`;
      if (
        req.headers.origin ||
        req.headers["sec-fetch-site"] === "cross-site" ||
        (req.headers.host !== expected &&
          req.headers.host !== `localhost:${localPort}`)
      )
        throw Object.assign(new Error("仅允许本机应用请求"), { status: 403 });
      if (req.url === "/agy-events") {
        if (req.method !== "POST") throw Object.assign(new Error("仅支持 POST"), { status: 405 });
        const token = String(req.headers["x-ass-hook-token"] || "");
        if (!authorized(token, this.clientToken))
          throw Object.assign(new Error("无效监控事件凭据"), { status: 401 });
        const payload = await readJSON(req, 64 * 1024);
        this.onAgyEvent?.(payload);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === "/agy-mcp" || req.url.startsWith("/agy-mcp/")) {
        if (!this.onAgyMcp)
          throw Object.assign(new Error("Antigravity MCP 桥接未启用"), { status: 404 });
        client = "antigravity";
        this.requests.set(req, { client, res, controller });
        this.onActivity();
        await this.onAgyMcp(this, req, res);
        return;
      }
      if (req.url !== "/health") {
        if (/^\/(?:clients\/codex|v1)(?:\/|$)/.test(req.url) && !decisionPath.test(req.url))
          throw Object.assign(Error("旧路由入口已移除，请重新同步 ASS 接入配置"), { status: 404 });
        const scoped = /^\/clients\/(ASS|claude|opencode|pi|dsh|agy|freehand)(\/.*)$/.exec(
          req.url,
        );
        client =
          scoped?.[1] || (req.url.startsWith("/harness/") ? "legacy" : "codex");
        if (client === "ASS") client = "codex"; // Public route name; same auth, isolation and lifecycle.
        if (client === "agy") client = "antigravity";
        if (scoped) req.url = scoped[2];
        if (req.url.startsWith("/diagnostics/")) {
          if (req.headers["x-ass-probe-token"] !== this.clientToken)
            throw Object.assign(new Error("无效检测凭据"), { status: 401 });
          client = "diagnostics";
          req.url = req.url.slice("/diagnostics".length);
          if (!this.allowClient(client))
            throw Object.assign(new Error("接入正在切换，请稍后检测"), {
              status: 503,
            });
        } else if (!this.allowClient(client)) {
          throw Object.assign(
            new Error(
              "此客户端的 ASS 接入已关闭或正在切换，请从客户端页面重新接入",
            ),
            { status: 503 },
          );
        }
        // Count at admission, including uploads: a stop must not race a request body.
        this.requests.set(req, { client, res, controller });
        this.onActivity();
      }
      if (decisionPath.test(req.url)) {
        await forwardHarness(this, req, res);
        return;
      }
      if (client === "antigravity") {
        await forwardAntigravity(this, req, res);
        return;
      }
      if (client === 'freehand' && /^\/v1\/(?:models|messages|chat\/completions)(?:\?[^#]*)?$/.test(req.url)) {
        await forwardHarness(this, req, res);
        return;
      }
      if (req.url.startsWith("/harness/") || req.url.startsWith("/models/")) {
        await forwardHarness(this, req, res);
        return;
      }
      const images = client === 'codex' && !workspaceRelay ? codexImagesRequest(req.url, req.method) : null;
      const bootstrap = images || (client !== "codex" ? null : workspaceRelay
        ? codexWorkspaceRequest(req.url, req.method)
        : req.method === "GET" ? codexBootstrapRequest(req.url) : null);
      if (bootstrap) {
        const state = this.getState(client) || {};
        const credential = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
        if ((workspaceRelay || images) && !/^Bearer\s+\S+$/i.test(req.headers.authorization || ''))
          throw Object.assign(Error('官方服务需要当前 OAuth 登录'), { status: 401 });
        if (state.accountless)
          throw Object.assign(Error("无账号模式不转发官方账户请求"), { status: 401 });
        if (images && credential === this.clientToken)
          throw Object.assign(Error('图片生成需要 Codex 官方 OAuth 登录，模型 API 凭据不能请求订阅图片服务'), { status: 403 });
        if (images && /^[a-f0-9]{64}$/i.test(credential) && !(state.gatewayAuth && authorized(credential, state.localToken)))
          throw Object.assign(Error('本机接入凭据已变化，请重新打开 Codex'), { status: 401 });
        const hasThirdPartyModels = Array.isArray(state.providers) && state.providers.some(
          (p) => p && p.enabled !== false && Array.isArray(p.models) && p.models.some((m) => m && m.enabled !== false),
        );
        // When third-party ASS models are injected, keep Codex Desktop on HTTP polling
        // (/backend-api/wham/usage through this relay) so OpenAI's raw usage push stream
        // cannot overwrite the softened quota state and lock the composer ~1 minute later.
        if (workspaceRelay && hasThirdPartyModels && isCodexUsagePushSubscription(req.url, req.method)) {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-ass-provider": "official",
            "x-ass-request-id": requestId,
          });
          res.end("{}");
          return;
        }
        const headers = officialRequestHeaders(req.headers);
        // This service request uses ASS's real Chromium transport identity.
        // Model Responses routes still preserve the original Codex User-Agent.
        if (workspaceRelay) delete headers['user-agent'];
        if (state.gatewayAuth && authorized(credential, state.localToken)) {
          if (!this.getOfficialAuth)
            throw Object.assign(Error("官方 OAuth 不可用，请在 Codex 账户中登录"), { status: 401 });
          const auth = await this.getOfficialAuth({ signal: controller.signal });
          if (!/^Bearer\s+\S+$/i.test(auth?.authorization || "") || images && auth.authorization === req.headers.authorization)
            throw Object.assign(Error("官方 OAuth 不可用，请重新登录"), { status: 401 });
          delete headers["chatgpt-account-id"];
          Object.assign(headers, auth);
        }
        secrets.push(headers.authorization?.replace(/^Bearer\s+/i, ""));
        this.active++;
        this.controllers.add(controller);
        armTimeout();
        res.on("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        if (images) route = { source: 'OpenAI 官方图片', body: {} };
        const body = (workspaceRelay || images) && !['GET','HEAD'].includes(req.method) ? await readBytes(req) : undefined;
        failureLayer = 'network';
        const response = await this.fetch(bootstrap.upstreamUrl, {
          method: workspaceRelay || images ? req.method : "GET", headers, ...(body ? { body } : {}), signal: controller.signal,
          redirect: "error", credentials: "omit",
        }, "system");
        httpStatus = response.status;
        failureLayer = 'upstream';
        upstreamId = upstreamRequestId(response.headers, secrets);
        const contentType = response.headers.get("content-type") || "application/octet-stream";
        const softenUsage = !images && response.ok && hasThirdPartyModels
          && isCodexUsageRequest(req.url, req.method) && /json/i.test(contentType);
        const forwardedHeaders = upstreamResponseHeaders(response.headers, secrets);
        res.writeHead(response.status, {
          ...(hasThirdPartyModels ? softenCodexRateLimitHeaders(forwardedHeaders) : forwardedHeaders),
          "content-type": contentType,
          "x-ass-provider": "official",
          "x-ass-request-id": requestId,
        });
        forwardingError = true;
        let sample = '';
        if (softenUsage && response.body) {
          const MAX_USAGE_BYTES = 512 * 1024;
          const chunks = [];
          let total = 0, oversized = false;
          for await (const chunk of response.body) {
            const buf = Buffer.from(chunk);
            if (!oversized && total + buf.length <= MAX_USAGE_BYTES) {
              chunks.push(buf);
              total += buf.length;
            } else {
              if (!oversized) {
                oversized = true;
                for (const prev of chunks) await write(res, prev);
                chunks.length = 0;
              }
              await write(res, buf);
            }
          }
          if (!oversized) {
            const raw = Buffer.concat(chunks, total);
            let output = raw;
            try {
              const unlocked = unlockCodexThirdPartyUsage(JSON.parse(raw.toString("utf8")));
              if (unlocked.changed) output = Buffer.from(JSON.stringify(unlocked.value), "utf8");
            } catch {}
            await write(res, output);
          }
        } else if ((!images || !response.ok) && /json|text\/|event-stream/i.test(contentType))
          sample = await forwardErrorBody(response, chunk => write(res, chunk), secrets);
        else if (response.body) for await (const chunk of response.body) await write(res, chunk);
        if (!response.ok) {
          const summary = summarizeUpstreamError(sample, response.status, response.headers.get("content-type"), secrets);
          upstreamFailure = summary.diagnostic;
        }
        res.end();
        this.log({
          time: new Date().toISOString(), source: images ? 'OpenAI 官方图片' : workspaceRelay ? "OpenAI 官方服务" : "OpenAI 官方账户设置", model: "",
          status: response.status, ms: Date.now() - began, ok: response.ok,
          httpStatus, httpOk: response.ok, taskOk: response.ok, requestId, upstreamRequestId: upstreamId,
          ...(upstreamFailure ? { failure: upstreamFailure.failure, error: upstreamFailure.message } : {}),
        });
        return;
      }
      if (req.url === "/health" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ service: "ass", version: 1, active: this.active }),
        );
        return;
      }
      const match = /^\/v1\/responses(\/compact)?$/.exec(req.url);
      if (req.method !== "POST" || !match)
        throw Object.assign(
          new Error("此路由仅支持 POST /v1/responses 或 /compact"),
          { status: 404 },
        );
      if (!/^Bearer\s+\S+$/i.test(req.headers.authorization || ""))
        throw Object.assign(new Error("需要 Codex 登录凭据"), { status: 401 });
      const body = this.reasoning.expand(this.compaction.expand(await readJSON(req)));
      requestedModel = body.model;
      const state = this.getState(this.requests.get(req)?.client);
      const credential = req.headers.authorization.replace(/^Bearer\s+/i, "");
      const gatewayAuthenticated = state.gatewayAuth && authorized(credential, state.localToken);
      // Old OpenAI-bound threads still send native OAuth after the global
      // provider changes. Keep those requests working; never forward our local
      // bearer to an official or third-party service.
      if (state.gatewayAuth && !gatewayAuthenticated && credential !== this.clientToken && /^[a-f0-9]{64}$/.test(credential))
        throw Object.assign(Error('本机接入凭据已变化，请重新打开 Codex'), { status: 401 });
      if (state.accountless) {
        if (!this.authorizeLocal(client, state, credential))
          throw Object.assign(Error(accountlessCredentialError(credential)), { status: 401 });
        if (typeof body.model !== "string" || !body.model.includes("::"))
          throw Object.assign(Error("无账号模式仅允许使用已注入的模型；请新建对话并选择 ASS 模型"), { status: 403 });
      }
      compactOperation = !!match[1] || compactionRequested(body);
      route = routeFor(body, state, match[1] || "");
      const pending = this.requests.get(req);
      this.monitorRequest(req, { requestId, model: body.model, source: route.source, protocol: route.protocol,
        providerId: route.official ? 'official' : route.provider.id,
        ...(match[1] || compactionRequested(body) ? { operation: 'compaction' } : {}) }, metrics);
      compacting = !route.official && compactionRequested(body);
      if (compacting) route.body = this.compaction.prepare(route.body, route.model);
      if (route.official && req.headers.authorization.replace(/^Bearer\s+/i, "") === this.clientToken)
        throw Object.assign(new Error("此窗口使用模型 API 凭据，不能请求 ChatGPT 订阅模型；请从官方账户卡片启动"), { status: 403 });
      const headers = route.official
        ? officialRequestHeaders(req.headers)
        : { ...route.provider.extraHeaders, ...providerSessionHeaders(route.provider, req.headers) };
      if (route.official && gatewayAuthenticated) {
        if (!this.getOfficialAuth) throw Object.assign(Error("官方 OAuth 不可用，请在 Codex 账户中登录"), { status: 401 });
        const auth = await this.getOfficialAuth({ signal: controller.signal });
        if (!/^Bearer\s+\S+$/i.test(auth?.authorization || '') || auth.authorization === req.headers.authorization)
          throw Object.assign(Error("官方 OAuth 不可用，请重新登录"), { status: 401 });
        delete headers['chatgpt-account-id'];
        Object.assign(headers, auth);
      }
      headers["content-type"] = "application/json";
      headers.accept = route.official
        ? headers.accept || (body.stream === false || match[1] ? 'application/json' : 'text/event-stream')
        : "text/event-stream";
      if (!route.official) {
        if (route.protocol === "anthropic") {
          headers["x-api-key"] = route.provider.apiKey;
          headers["anthropic-version"] = "2023-06-01";
          const beta = filterAnthropicBetaHeader(req.headers["anthropic-beta"], route.provider);
          if (beta) headers["anthropic-beta"] = beta;
        } else headers.authorization = "Bearer " + route.provider.apiKey;
      }
      secrets.push(route.provider?.apiKey, headers.authorization?.replace(/^Bearer\s+/i, ''), headers['x-api-key']);
      const mifyGemini = mifyTeamGemini(route.provider, route.model);
      const unavailableSearch = mifyGemini || woyaoGemini(route.provider, route.model) &&
        route.body.tools?.some(tool => ['function', 'custom', 'namespace'].includes(tool.type));
      const foreignCodex = client === 'codex' && !route.official && officialApiService(route.provider) !== 'openai';
      const tools = route.body.tools;
      const searchKey = foreignCodex && route.protocol === 'openai-responses' && !match[1] && !compacting &&
        !unavailableSearch && Array.isArray(tools) && tools.some(isNativeSearch)
        ? JSON.stringify([route.provider.id, route.url, route.model.model, [...new Set(tools.map(tool => tool?.type))].sort()])
        : null;
      const portable = route.protocol !== 'openai-responses' || unavailableSearch
        ? portableRequest(route.body) : { body: route.body, omittedTools: [] };
      omittedTools = portable.omittedTools;
      // This gateway drops array-schema items before reaching Vertex. Keep the
      // native function contract in a JSON string and restore it for Codex.
      const encodeArrayArguments = mifyGemini && route.model?.codexToolMode !== 'native';
      const standardTools = route.official ? portable.body : withoutInputItem(portable.body, 'additional_tools');
      const responsesSearch = foreignCodex && route.protocol === 'openai-responses' && !compacting &&
        route.model.codexToolMode !== 'native' && Array.isArray(tools) &&
        tools.some(tool => tool.type === 'tool_search' && (tool.execution ?? 'client') === 'client');
      const nativeToolBridge = route.protocol === 'openai-responses' &&
        (responsesSearch || encodeArrayArguments || needsResponsesToolBridge(route.provider, standardTools, route.model));
      const clientToolSearch = responsesSearch || (client === 'codex' && !route.official && route.protocol === 'openai-chat' &&
        route.model.codexToolSearch === true && !compacting);
      const bridgeBody = route.protocol !== 'openai-responses'
        ? withoutInputItem(clientToolSearch ? portable.body : standardTools, 'configuration_update') : responsesSearch ? portable.body : standardTools;
      const replayClientSearch = route.protocol !== 'openai-responses' && Array.isArray(bridgeBody.input) &&
        bridgeBody.input.some(item => ['tool_search_call', 'tool_search_output'].includes(item?.type));
      const bridge = route.protocol !== "openai-responses" || nativeToolBridge
        ? toolBridge(bridgeBody, { encodeArrayArguments, clientToolSearch, replayClientSearch }) : null;
      const reasoningView = route.protocol === 'openai-responses' && nativeDeepSeek(route.provider) ? this.reasoning.view() : null;
      const originalRequest =
        route.protocol === "openai-responses"
          ? bridge?.request || portable.body
          : convertRequest(bridge.request, route.model, route.protocol);
      const learned = searchKey ? this.searchRejections.get(searchKey) : null;
      const rejectedTypes = searchKey ? new Set(learned?.until > Date.now() ? learned.types : []) : null;
      let request = route.official ? originalRequest : applyBodyOverrides(originalRequest, route.model);
      if (rejectedTypes?.size) {
        const fallback = portableRequest(request, rejectedTypes);
        request = fallback.body;
        omittedTools = fallback.omittedTools;
      }
      if (omittedTools.length) res.setHeader('x-ass-unavailable-tools', omittedTools.join(', '));
      const outputEvent = foreignCodex ? plaintextCollaborationEvent : undefined;
      this.active++;
      this.controllers.add(controller);
      armTimeout(true);
      res.on("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      failureLayer = 'network';
      const responsesLite = route.official &&
        headers['x-openai-internal-codex-responses-lite']?.toLowerCase() === 'true';
      const send = async requestBody => {
        // Retries can rebuild the body while keeping the original Lite header.
        // Lite requires both settings on every request, including compatibility
        // and compaction retries.
        if (responsesLite && (requestBody.reasoning?.context !== 'all_turns' || requestBody.parallel_tool_calls !== false)) {
          requestBody = { ...requestBody, reasoning: { ...requestBody.reasoning, context: 'all_turns' }, parallel_tool_calls: false };
        }
        const response = await this.fetch(
          route.url,
          {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody),
            signal: controller.signal,
            redirect: "error",
            credentials: "omit",
          },
          route.network,
        );
        armTimeout(true);
        return response;
      };
      const sendCompatible = requestBody => this.protocolCompatibility.send(requestBody, send, {
        provider: route.provider, url: route.url, protocol: route.protocol, codex: client === 'codex', signal: controller.signal,
        bridgeResponsesTools: foreignCodex && route.protocol === 'openai-responses' && !nativeToolBridge &&
          route.model.codexToolMode !== 'native' ? body => toolBridge(withoutInputItem(body, 'additional_tools')) : undefined,
      });
      let { response: upstreamResponse, sample: compatibilityError, bridge: retryBridge } =
        await sendWithEncryptedHistoryFallback(request, sendCompatible, controller.signal);
      // Native remote compaction may reject a mixed-provider history. Retry
      // once on the same account with inert tool history and no callable tools.
      if (route.official && !match[1] && compactionRequested(body) &&
          [400, 422].includes(upstreamResponse.status) && this.compaction.crypto &&
          !body.previous_response_id && body.input.at(-1)?.type === 'compaction_trigger' &&
          body.input.filter(item => item?.type === 'compaction_trigger').length === 1) {
        const summary = this.compaction.prepare(route.body, {});
        delete summary.max_output_tokens;
        delete summary.reasoning;
        summary.stream = true;
        void upstreamResponse.body?.cancel().catch(() => {});
        compacting = true;
        upstreamResponse = await send(summary);
        compatibilityError = undefined;
      }
      let upstreamError;
      // Reissue only an explicit tool-type rejection received before generation.
      // Keep the original diagnostic when the error has a different cause.
      while (searchKey && [400, 422].includes(upstreamResponse.status) && request.tools.some(isNativeSearch)) {
        httpStatus = upstreamResponse.status;
        failureLayer = 'upstream';
        upstreamId = upstreamRequestId(upstreamResponse.headers, secrets);
        const sample = compatibilityError ?? await errorSample(upstreamResponse, controller.signal);
        controller.signal.throwIfAborted();
        upstreamError = summarizeUpstreamError(sample, httpStatus, upstreamResponse.headers.get('content-type'), secrets);
        const type = rejectedSearchType(sample, upstreamError.message, request.tools);
        if (!type) break;
        rejectedTypes.add(type);
        const fallback = portableRequest(originalRequest, rejectedTypes);
        request = fallback.body;
        omittedTools = fallback.omittedTools;
        res.setHeader('x-ass-unavailable-tools', omittedTools.join(', '));
        this.searchRejections.delete(searchKey);
        if (this.searchRejections.size >= 256) this.searchRejections.delete(this.searchRejections.keys().next().value);
        this.searchRejections.set(searchKey, { types: [...rejectedTypes], until: Date.now() + 60 * 60 * 1000 });
        httpStatus = null;
        upstreamId = undefined;
        failureLayer = 'network';
        ({ response: upstreamResponse, sample: compatibilityError, bridge: retryBridge } = await sendCompatible(request));
        upstreamError = undefined;
      }
      const response = upstreamResponse.ok ? metrics.observe(upstreamResponse, controller.signal, () => armTimeout(true)) : upstreamResponse;
      httpStatus = response.status;
      failureLayer = 'upstream';
      upstreamId = upstreamRequestId(response.headers, secrets);
      if (pending?.monitor) Object.assign(pending.monitor, { httpStatus, upstreamRequestId: upstreamId });
      if (!response.ok) {
        if (client === 'diagnostics')
          throw diagnosticError(await responseFailure(response, { signal: controller.signal, sample: compatibilityError }));
        if (route.official) {
          const hasThirdParty = Array.isArray(state.providers) && state.providers.some(
            (p) => p && p.enabled !== false && Array.isArray(p.models) && p.models.some((m) => m && m.enabled !== false),
          );
          const contentType = response.headers.get('content-type');
          const beginForwarding = type => {
            forwardingError = true;
            const forwarded = upstreamResponseHeaders(response.headers, secrets);
            res.writeHead(response.status, {
              ...(hasThirdParty ? softenCodexRateLimitHeaders(forwarded) : forwarded),
              'content-type': type,
              'x-ass-provider': 'official', 'x-ass-request-id': requestId,
            });
          };
          // Preserve upstream errors with a body. Wait for the first response byte
          // so an empty response can carry a diagnostic instead of "Unknown error".
          const upstreamType = contentType || 'application/octet-stream';
          if (response.status < 400) beginForwarding(upstreamType);
          const sample = await forwardErrorBody(response, chunk => {
            if (!res.headersSent) beginForwarding(upstreamType);
            return write(res, chunk);
          }, secrets);
          const summary = summarizeUpstreamError(sample, response.status, contentType, secrets);
          upstreamFailure = summary.diagnostic;
          if (!res.headersSent) {
            beginForwarding('application/json; charset=utf-8');
            res.end(JSON.stringify({ error: { code: 'upstream_http_error',
              message: `官方上游返回 HTTP ${response.status}，未提供错误正文。ASS 请求 ID ${requestId}` } }));
          } else res.end();
          throw Object.assign(Error(summary.message), { status: response.status, code: 'upstream_http_error' });
        }
        const summary = upstreamError || summarizeUpstreamError(
          compatibilityError ?? await forwardErrorBody(response, () => {}, secrets), response.status, response.headers.get('content-type'), secrets);
        upstreamFailure = summary.diagnostic;
        throw Object.assign(new Error(summary.message), { status: response.status, code: 'upstream_http_error' });
      }
      if (route.protocol !== 'openai-responses' || (body.stream !== false && !match[1])) failureLayer = 'stream';
      if (compacting) {
        const checkpoint = await this.compaction.collect(response, route.protocol, controller.signal, body.model);
        controller.signal.throwIfAborted();
        res.writeHead(response.status, { 'content-type': body.stream === false ? 'application/json' : 'text/event-stream',
          'cache-control': 'no-store', 'x-ass-provider': route.official ? 'official' : route.provider.id, 'x-ass-request-id': requestId });
        if (body.stream === false) await write(res, JSON.stringify(checkpoint));
        else for (const event of this.compaction.events(checkpoint))
          await write(res, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      } else if (nativeToolBridge || retryBridge || reasoningView) {
        const responsesBridge = retryBridge || bridge;
        if (body.stream === false || match[1]) {
          const { value } = await readTaskJSON(response);
          const toolsRestored = responsesBridge ? responsesBridge.response(value) : value;
          const restored = reasoningView ? reasoningView.response(toolsRestored) : toolsRestored;
          res.writeHead(response.status, { 'content-type': 'application/json',
            'x-ass-provider': route.provider.id, 'x-ass-request-id': requestId });
          await write(res, JSON.stringify(foreignCodex ? plaintextCollaborationResponse(restored) : restored));
        } else {
          res.writeHead(response.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
            'x-ass-provider': route.provider.id, 'x-ass-request-id': requestId });
          res.flushHeaders();
          let events = nativeResponsesEvents(response.body, controller.signal);
          if (reasoningView) events = reasoningView.restore(events);
          if (responsesBridge) events = responsesBridge.restore(events);
          for await (const original of events) {
            const event = outputEvent ? outputEvent(original) : original;
            await write(res, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
        }
      } else if (route.protocol === "openai-responses") {
        let contentType = response.headers.get("content-type");
        const streaming = body.stream !== false && !match[1];
        if (!streaming) {
          const { text, value } = await readTaskJSON(response);
          const projected = foreignCodex ? plaintextCollaborationResponse(value) : value;
          res.writeHead(response.status, { ...(route.official ? upstreamResponseHeaders(response.headers, secrets) : {}),
            'content-type': response.headers.get('content-type') || 'application/json',
            'x-ass-provider': route.official ? 'official' : route.provider.id, 'x-ass-request-id': requestId });
          await write(res, projected === value ? text : JSON.stringify(projected));
        } else {
        const reader = response.body.getReader();
        const monitor = streaming ? new SseMonitor(outputEvent, !route.official) : null;
        let streamError;
        let observedCR = false;
        const emit = async (chunk, done = false) => {
          if (route.official) {
            // Observe task completion without reserializing frames or dropping
            // heartbeat comments, IDs, retry fields or native failure events.
            // A terminal CR can be the first byte of CRLF. Delay observing that
            // byte until the next chunk, or cancelling here loses the final LF.
            const bytes = chunk ? Buffer.from(chunk) : Buffer.alloc(0);
            const observed = observedCR ? Buffer.concat([Buffer.from('\r'), bytes]) : bytes;
            observedCR = !done && observed.at(-1) === 13;
            const complete = observedCR ? observed.subarray(0, -1) : observed;
            try {
              if (complete.length) monitor?.feed(complete);
              if (done) monitor?.feed(null, true);
            } catch (error) { streamError = error; }
            if (chunk) await write(res, chunk);
          } else if (monitor) {
            for (const frame of monitor.feed(chunk, done)) await write(res, frame);
          } else if (chunk) await write(res, chunk);
        };
        try {
          let first;
          if (
            streaming &&
            (!contentType || !contentType.includes("text/event-stream"))
          ) {
            // Some trusted enterprise gateways omit Content-Type. Verify bytes, never accept HTML/JSON as SSE.
            const chunks = [];
            let length = 0;
            let sample = "";
            while (length < 16384) {
              const next = await reader.read();
              if (next.done) break;
              chunks.push(Buffer.from(next.value));
              length += next.value.length;
              sample = Buffer.concat(chunks).toString("utf8");
              if (sample.includes("\n")) break;
            }
            if (!/^\s*(?:event:|data:|:)/.test(sample))
              throw Object.assign(
                new Error("上游未返回 SSE 流，请检查模型协议设置"),
                { status: 502 },
              );
            first = Buffer.concat(chunks);
            contentType = "text/event-stream";
          }
          res.writeHead(response.status, {
            ...(route.official ? upstreamResponseHeaders(response.headers, secrets) : {}),
            "content-type": contentType || "application/json",
            "cache-control": "no-cache",
            "x-ass-provider": route.official ? "official" : route.provider.id,
            'x-ass-request-id': requestId,
          });
          res.flushHeaders();
          if (first) await emit(first);
          while (!monitor?.ended && !streamError) {
            const { value, done } = await reader.read();
            if (done) {
              await emit(null, true);
              break;
            }
            await emit(value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (streamError) { res.end(); throw streamError; }
        }
      } else if (body.stream === false) {
        let final;
        for await (const event of bridge.restore(translateStream(
          response.body,
          route.protocol,
          body.model,
          { includeReasoning: true, parseThinkTags: route.model?.parseThinkTags !== false },
        )))
          if (
            event.response?.status === "completed" ||
            event.response?.status === "incomplete"
          )
            final = event.response;
        res.writeHead(200, { "content-type": "application/json" });
        res.write(JSON.stringify(foreignCodex ? plaintextCollaborationResponse(final) : final));
      } else {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.flushHeaders();
        for await (const original of bridge.restore(translateStream(
          response.body,
          route.protocol,
          body.model,
          { includeReasoning: true, parseThinkTags: route.model?.parseThinkTags !== false },
        ))) {
          const event = outputEvent ? outputEvent(original) : original;
          await write(
            res,
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        }
      }
      res.end();
      this.log({
        time: new Date().toISOString(),
        source: route.source,
        model: body.model,
        status: response.status,
        ms: Date.now() - began,
        ok: true,
        httpStatus, httpOk: httpStatus >= 200 && httpStatus < 300, taskOk: true,
        requestId, upstreamRequestId: upstreamId,
        client, protocol: route.protocol, providerId: route.official ? 'official' : route.provider.id,
        startedAt: new Date(began).toISOString(),
        ...metrics.snapshot(),
        ...(compactOperation ? { operation: 'compaction' } : {}),
        ...(omittedTools.length ? { omittedTools } : {}),
      });
    } catch (error) {
      if (controller.signal.reason?.name === 'TimeoutError') error = controller.signal.reason;
      const observedFailure = upstreamFailure || metrics.taskFailure || requestFailure(error, { httpStatus, layer: failureLayer, signal: controller.signal });
      const diagnostic = client === 'diagnostics' || error?.diagnostic ? observedFailure : null;
      const responseStatus = diagnostic?.httpStatus >= 400 ? diagnostic.httpStatus : error.status || 502;
      let message = controller.signal.aborted && error.name !== 'TimeoutError'
        ? "请求已取消"
        : error instanceof SyntaxError
          ? "请求或上游流中的 JSON 数据无效"
          : error.message;
      message = redact(message, secrets);
      if (diagnostic?.failure?.kind && diagnostic.failure.kind !== 'unknown') message = diagnostic.message;
      if (forwardingError) {
        // The original HTTP error was already forwarded. Never append an SSE
        // error or replace HTML/JSON with a second ASS-generated response.
        if (!res.writableEnded && !res.destroyed) res.destroy();
      } else if (res.headersSent) {
        if (!res.destroyed && !res.writableEnded) {
          const streamFailure = {
            code: diagnostic?.failure.code || (error.name === 'TimeoutError' ? error.code : 'stream_failed'),
            message: diagnostic?.message || (error.name === 'TimeoutError' ? message : '上游流中断，请重试'),
          };
          if (client === 'codex' && observedFailure.failure?.kind === 'stream') {
            streamFailure.message = '上游在 Responses 结束事件前断开，未确认本轮完成';
            const failed = { type: 'response.failed', response: { status: 'failed', error: streamFailure } };
            res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`);
          } else {
            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: streamFailure })}\n\n`);
          }
          res.end();
        }
      } else {
        res.writeHead(responseStatus, {
          "content-type": "application/json",
          ...(diagnostic ? { 'x-ass-diagnostic-error': '1' } : {}),
        });
        res.end(
          JSON.stringify({
            error: { code: error.code || "route_error", message: diagnostic?.message || message },
            ...(diagnostic ? { diagnostic } : {}),
          }),
        );
      }
      this.log({
        time: new Date().toISOString(),
        source: route?.source || "本地",
        model: requestedModel || route?.body.model || "",
        status: responseStatus,
        ms: Date.now() - began,
        ok: false,
        httpStatus, httpOk: httpStatus !== null && httpStatus >= 200 && httpStatus < 300, taskOk: false,
        error: observedFailure.message,
        failure: observedFailure.failure,
        requestId, upstreamRequestId: upstreamId,
        client, protocol: route?.protocol, providerId: route?.official ? 'official' : route?.provider?.id,
        startedAt: new Date(began).toISOString(),
        ...metrics.snapshot(),
        ...(diagnostic ? { diagnostic } : {}),
        ...(compactOperation ? { operation: 'compaction' } : {}),
      });
    } finally {
      this.requests.delete(req);
      controller.abort();
      clearTimeout(timer);
      if (this.controllers.delete(controller)) this.active--;
      this.onActivity();
    }
  }
}
module.exports = { Router, routeFor };
