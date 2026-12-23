const { zstdCompressSync } = require('node:zlib');
const { parentPort, workerData } = require("node:worker_threads");
const { isDeepStrictEqual: equal } = require("node:util");
const { scan } = require("./usage-readers.cjs");
const { selectUsage } = require("./usage-drilldown.cjs");
const { usageWindow } = require("./usage-common.cjs");
const { loadUsageLedger, retainObservations, saveUsageLedger } = require("./usage-ledger.cjs");

const content = snapshot => {
  if (!snapshot) return null;
  const { updatedAt, ...usage } = snapshot;
  return usage;
};
let previous = workerData || {};
let records, ledger, ledgerZone;
parentPort.on("message", async ({ options, saveFailed, selection, port }) => {
  if (port) {
    try {
      if (!records) throw Error("用量明细尚未读取，请刷新本地用量");
      port.postMessage({ result: await selectUsage(records, selection) });
    } catch (error) {
      port.postMessage({ error: error.message });
    } finally {
      port.close();
    }
    return;
  }
  try {
    const window = usageWindow(options.now || Date.now());
    let warning, superseded;
    if (ledgerZone !== window.timeZone) {
      ledger = undefined;
      ledgerZone = window.timeZone;
    }
    if (ledger === undefined) {
      try { ledger = loadUsageLedger(options.dataDir, window); }
      catch { warning = "用量日归档读取失败，保留原文件"; }
    }
    const retained = retainObservations(ledger, previous.snapshot?.timeZone === window.timeZone ? previous.cache : undefined);
    const result = await scan({ ...options, incremental: true }, previous.cache, previous.locations, (value, replaced) => {
      records = value;
      superseded = replaced;
    }, retained);
    if (!warning) {
      try { ledger = saveUsageLedger(options.dataDir, result.snapshot, records, superseded, ledger); }
      catch { warning = "用量日归档保存失败，将在下次刷新重试"; }
    }
    const changed = saveFailed || !equal(result.cache, previous.cache) ||
      !equal(result.locations, previous.locations) || !equal(content(result.snapshot), content(previous.snapshot));
    // Compress before crossing the worker boundary. The main process only
    // encrypts the compact payload, even for year-long session histories.
    const payload = changed ? 'zstd:' + zstdCompressSync(JSON.stringify({ version: 2, ...result })).toString('base64') : undefined;
    previous = result;
    const snapshot = warning ? { ...result.snapshot, error: warning } : result.snapshot;
    parentPort.postMessage({ snapshot, payload });
  } catch {
    parentPort.postMessage(null);
  }
});
