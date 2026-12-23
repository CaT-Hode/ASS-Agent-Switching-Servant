export const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
export const MIN_STABLE_TPS_MS = 1000;
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
export const requestRangeMs = range => range === 'hour' ? HOUR_MS : range === 'day' ? DAY_MS : range === 'week' ? 7 * DAY_MS : 0;
export const visibleTps = (tokens, ms) => known(tokens) && known(ms) && ms > 0 ? tokens * 1000 / ms : null;
export const shortVisibleSample = row => !row.inProgress && known(row.tps) && row.visibleMs > 0 && row.visibleMs < MIN_STABLE_TPS_MS;
export const requestOK = row => row.taskOk ?? row.ok ?? false;
export const isNativeObservation = row => row.protocol === 'antigravity-native' ||
  row.observation === 'antigravity-transcript' || row.observation === 'antigravity-hook';
export function emptyStats() {
  return { calls: 0, completed: 0, observed: 0, running: 0, liveTps: 0, liveTpsSamples: 0, liveEstimated: false, passed: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, usageSamples: 0,
    inputSamples: 0, outputSamples: 0, cacheReadSamples: 0, cacheWriteSamples: 0,
    cacheSamples: 0, cachedInput: 0, cacheReadForRate: 0, tpsSamples: 0, visibleTokens: 0, visibleMs: 0, tpsEstimated: false,
    endToEndSamples: 0, endToEndOutput: 0, endToEndMs: 0, ttftSamples: 0, ttftTotal: 0 };
}
export function addRequestStats(stats, row) {
  if (row.stats) {
    for (const key of Object.keys(row.stats)) {
      if (!Object.hasOwn(stats, key)) continue;
      const value = row.stats[key];
      if (typeof stats[key] === 'boolean') stats[key] ||= value === true;
      else if (known(value)) stats[key] += value;
    }
    return;
  }
  stats.calls++;
  if (row.inProgress) {
    stats.running++;
    if (known(row.tps)) { stats.liveTps += row.tps; stats.liveTpsSamples++; stats.liveEstimated ||= row.tpsEstimated; }
    return;
  }
  const observed = isNativeObservation(row);
  if (observed) stats.observed++;
  else {
    stats.completed++;
    if (requestOK(row)) stats.passed++;
  }
  const usage = row.usage;
  if (known(usage?.inputTokens) || known(usage?.outputTokens)) stats.usageSamples++;
  if (known(usage?.inputTokens)) { stats.input += usage.inputTokens; stats.inputSamples++; }
  if (known(usage?.outputTokens)) { stats.output += usage.outputTokens; stats.outputSamples++; }
  if (known(usage?.reasoningTokens)) stats.reasoning += usage.reasoningTokens;
  if (known(usage?.cacheWriteTokens)) { stats.cacheWrite += usage.cacheWriteTokens; stats.cacheWriteSamples++; }
  if (known(usage?.cacheReadTokens)) { stats.cacheRead += usage.cacheReadTokens; stats.cacheReadSamples++; }
  if (known(usage?.cacheReadTokens) && known(usage?.inputTokens)) {
    stats.cacheSamples++; stats.cacheReadForRate += usage.cacheReadTokens; stats.cachedInput += usage.inputTokens;
  }
  if (!observed && requestOK(row) && row.visibleMs >= MIN_STABLE_TPS_MS && visibleTps(row.visibleTokens, row.visibleMs) !== null) {
    stats.tpsSamples++; stats.visibleTokens += row.visibleTokens; stats.visibleMs += row.visibleMs;
    stats.tpsEstimated ||= row.tpsEstimated === true;
  }
  if (requestOK(row) && known(row.ms) && row.ms >= MIN_STABLE_TPS_MS && known(usage?.outputTokens) && usage.outputTokens > 0 && known(row.endToEndTps)) {
    stats.endToEndSamples++; stats.endToEndOutput += usage.outputTokens; stats.endToEndMs += row.ms;
  }
  if (!observed && known(row.ttftMs)) { stats.ttftSamples++; stats.ttftTotal += row.ttftMs; }
}
