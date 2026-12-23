const { inspectStream } = require("./model-inspection.cjs");
const { readTaskJSON } = require("./task-outcome.cjs");
const { validDecisionProbe } = require("./decision.mjs");
const { responseFailure, classifyFailure, diagnosticError } = require("./diagnostic-failure.cjs");
async function inspectConnectionResponse(response, protocol, metrics, { relay = false, signal } = {}) {
  metrics?.headers(response, { relay });
  if (!response.ok) throw diagnosticError(await responseFailure(response, { relay, signal }));
  try {
    if (protocol === "systemone") {
      const { value } = await readTaskJSON(response);
      if (!validDecisionProbe(value)) throw Error("决策响应未返回有效的判断概率");
      metrics?.observe(value);
      return { message: "连接成功 · 收到结构化决策", protocol };
    }
    const inspected = await inspectStream(response.body, protocol, undefined, metrics?.observe, signal);
    if (!inspected.completed || !inspected.text) throw Error("未收到完整结束事件");
    return { message: "连接成功 · 完整流式响应", protocol };
  } catch (error) {
    signal?.throwIfAborted();
    throw diagnosticError(classifyFailure(error, { httpStatus: response.status, layer: "stream" }));
  }
}
module.exports = { inspectConnectionResponse };
