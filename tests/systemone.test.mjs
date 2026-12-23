import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { Router } = require("../core/router.cjs");
const { makeCatalog, normalizeProvider, codexModelId } = require("../core/models.cjs");
const { protocolEndpoint } = require("../core/provider-transport.cjs");
const { injectionCatalog } = require("../core/client-policy.cjs");
const { discoverModels, discoveredModelInput, probeCapabilities } = require("../core/model-inspection.cjs");
const { ProtocolNegotiation } = require("../core/protocol-negotiation.cjs");

const upstream = {
  id: "relay", name: "Example", baseUrl: "https://gateway.example/v1",
  enabled: true, apiKey: "upstream-credential", wireApi: "openai-chat",
};
const modelId = "bocha/bocha-jev-v1";
const questions = { audit: { type: "choice", criteria: { a: "A", b: "B" } } };
const result = { model: "bocha-jev-v1", answers: { audit: { choice: "a" } },
  usage: { input_tokens: 42, output_tokens: 0 } };

test("SystemOne model cards resolve model, provider and default request addresses", async () => {
  const p = normalizeProvider({ ...upstream, models: [modelId] });
  const m = p.models[0];
  assert.equal(m.model, modelId);
  assert.equal(m.wireApi, "systemone");
  assert.equal(protocolEndpoint(p, m.wireApi, "", m), "https://gateway.example/v1/systemone");
  assert.equal(protocolEndpoint({ ...p, baseUrl: "https://gateway.example/v1/systemone" }, m.wireApi, "", m),
    "https://gateway.example/v1/systemone");
  const custom = normalizeProvider({ ...upstream, protocolPaths: { systemone: "/decide" }, models: [
    modelId, { model: "acme/decider", wireApi: "systemone", requestPath: "https://decision.example/api/check" },
    "acme/chat",
  ] });
  assert.equal(protocolEndpoint(custom, m.wireApi, "", custom.models[0]), "https://gateway.example/decide");
  assert.equal(protocolEndpoint(custom, m.wireApi, "", custom.models[1]), "https://decision.example/api/check");
  assert.throws(() => normalizeProvider({ ...upstream, models: [{ ...m, requestPath: "http://other.example/decision" }] }), /HTTPS/);
  assert.deepEqual(injectionCatalog("pi", [custom]).map(row => row.model), ["acme/chat"]);
  assert.ok(!makeCatalog([], [custom]).models.some(row => row.slug.endsWith("::" + modelId)));
  const listing = await discoverModels(p, async () => Response.json({ data: [{ id: "acme/decider", protocol: "systemone" }] }));
  assert.equal(discoveredModelInput(listing.models[0]).wireApi, "systemone");
});

test("discovery and manual selection use the same Decision protocol across gateways", async () => {
  const catalog = await discoverModels(upstream, async () => Response.json({ data: [
    { id: "region/bocha/bocha-jev-v1" }, { id: "alias-one", protocol: "decision" },
    { id: "alias-two", model_type: "Decision" }, { id: "alias-three", endpoints: ["/proxy/v1/systemone"] },
    { id: "decision-support-chat" },
  ] }));
  const provider = normalizeProvider({ ...upstream, models: catalog.models.map(discoveredModelInput) });
  assert.deepEqual(provider.models.map(m => m.wireApi),
    ["systemone", "systemone", "systemone", "systemone", "openai-chat"]);
  assert.equal(provider.models[0].model, "region/bocha/bocha-jev-v1");
  const forced = normalizeProvider({ ...upstream, models: [
    { model: modelId, wireApi: "openai-responses" }, { model: "vendor/scorer", wireApi: "decision" },
  ] });
  assert.deepEqual(forced.models.map(m => m.wireApi), ["openai-responses", "systemone"]);
});

test("Decision detection checks one structured answer and invalidates results on endpoint changes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ass-decision-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = normalizeProvider({ ...upstream, models: [modelId] });
  const m = p.models[0];
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), accept: init.headers.accept });
    return Response.json({ answers: { shape: { noul: url.endsWith("systemone") ? 0 : 2 } } });
  };
  const protocols = new ProtocolNegotiation({
    dataDir: dir, getProviders: () => [p], fetcher,
    crypto: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value) },
  });
  await protocols.ensure(p, m, { untilAvailable: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://gateway.example/v1/systemone");
  assert.equal(calls[0].accept, "application/json");
  assert.deepEqual(Object.keys(calls[0].body).sort(), ["model", "questions", "state"]);
  assert.equal(calls[0].body.questions.shape.type, "noul");
  assert.equal(protocols.get(p, m).protocols.systemone.status, "passed");
  await protocols.ensure(p, m);
  assert.equal(calls.length, 1);
  m.requestPath = "/scoring";
  assert.equal(protocols.get(p, m), null);
  await protocols.ensure(p, m);
  assert.equal(calls.at(-1).url, "https://gateway.example/scoring");
  assert.equal(protocols.get(p, m).protocols.systemone.status, "unknown");
  assert.equal(calls.length, 2);
  const report = await probeCapabilities(p, m, fetcher);
  assert.equal(report.requestCount, 1);
  assert.deepEqual(Object.keys(report.protocols), ["systemone"]);
});

test("decision requests through ASS preserve structured input, results, errors and client usage", async t => {
  const p = normalizeProvider({ ...upstream, models: [{ model: modelId, requestPath: "/api/native-decide" }] });
  const log = [], forwarded = [];
  const router = new Router({
    getState: () => ({ providers: [] }),
    getDecisionProviders: () => [p],
    log: row => log.push(row),
    fetchUpstream: async (url, init) => {
      const body = JSON.parse(init.body);
      forwarded.push({ url, body, auth: init.headers.authorization });
      if (body.state === "bad") return Response.json({ detail: [{ loc: ["state"], msg: "invalid" }] }, { status: 422 });
      return Response.json(result);
    },
  });
  await router.start(0);
  t.after(() => router.stop());
  const base = `http://127.0.0.1:${router.port}`;
  const request = (path, model, { state = { text: "sample" }, token = router.clientToken } = {}) =>
    fetch(base + path, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ model, state, questions }) });
  for (const [path, client, model] of [
    ["/v1/systemone", "codex", modelId],
    ["/clients/ASS/harness/relay/v1/systemone", "codex", modelId],
    ["/clients/claude/v1/systemone", "claude", codexModelId(p.id, modelId)],
    ["/clients/pi/harness/relay/v1/systemone", "pi", modelId],
    ["/clients/opencode/v1/systemone", "opencode", modelId],
    ["/clients/dsh/v1/systemone", "dsh", modelId],
    ["/clients/agy/v1/systemone", "antigravity", modelId],
  ]) {
    const response = await request(path, model);
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), result);
    assert.deepEqual(forwarded.at(-1), { url: "https://gateway.example/api/native-decide",
      body: { model: modelId, state: { text: "sample" }, questions }, auth: "Bearer upstream-credential" });
    assert.equal(log.at(-1).client, client);
    assert.equal(log.at(-1).usage.inputTokens, 42);
    assert.equal(log.at(-1).usage.outputTokens, 0);
  }
  const before = forwarded.length;
  assert.equal((await request("/clients/pi/v1/systemone", modelId, { token: "invalid" })).status, 401);
  assert.equal((await request("/diagnostics/v1/systemone", modelId)).status, 401);
  assert.equal(forwarded.length, before);
  const invalid = await request("/clients/ASS/v1/systemone", modelId, { state: "bad" });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).detail[0].msg, "invalid");
  assert.equal(log.at(-1).taskOk, false);
});
