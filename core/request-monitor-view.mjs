import { usageModelName } from './model-name.mjs';
import clients from './client-registry.cjs';
import { isNativeObservation, known, requestOK, emptyStats, requestRangeMs, addRequestStats as add } from './request-stats.mjs';
const { CLIENT_NAMES } = clients;
export { known, requestOK, emptyStats };
export const PROTOCOL_NAMES = { 'openai-responses': 'Responses', 'openai-chat': 'Chat Completions', anthropic: 'Messages', 'antigravity-native': '原生' };
export const clientName = id => id === 'diagnostics' ? '连接测试' : id === 'dsh' ? 'DSH' : CLIENT_NAMES[id] || '未记录';
export const providerName = row => row.source || '未标注';
export const requestKey = row => row.requestId || [row.time, row.model, row.source].join(':');
export const phaseName = row => row.phase === 'streaming' ? '生成中' : row.phase === 'waiting-output' ? '等待首输出' : '等待上游';
export const requestStatus = row => row.inProgress ? 'running' : isNativeObservation(row) ? 'observed' : requestOK(row) ? 'success' : 'failed';
export const fmt = (value, digits = 0) => known(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—';
export const seconds = value => known(value) ? (value / 1000).toFixed(2) + ' s' : '—';
export const aggregateTps = stats => stats.visibleMs > 0 ? stats.visibleTokens * 1000 / stats.visibleMs : null;
export const aggregateEndToEndTps = stats => stats.endToEndMs > 0 ? stats.endToEndOutput * 1000 / stats.endToEndMs : null;
export const currentTps = stats => stats.running ? stats.liveTpsSamples ? stats.liveTps : null : aggregateTps(stats);
export const cacheRate = stats => stats.cacheSamples && stats.cachedInput > 0 ? stats.cacheReadForRate / stats.cachedInput * 100 : null;
export const meanTtft = stats => stats.ttftSamples ? stats.ttftTotal / stats.ttftSamples : null;
export function monitorRows(rows, options, now = Date.now()) {
  const duration = requestRangeMs(options.range), since = duration ? now - duration : 0;
  const query = (options.search || '').trim().toLowerCase();
  const matching = [];
  for (const row of rows) {
    const time = Date.parse(row.time);
    if (!row.model || !(time >= since && time <= now) || (!options.diagnostics && row.client === 'diagnostics') ||
        row.operation === 'count_tokens' || (options.provider !== 'all' && providerName(row) !== options.provider) ||
        (options.client !== 'all' && (row.client || 'unknown') !== options.client) ||
        (options.status !== 'all' && requestStatus(row) !== options.status)) continue;
    if (query && ![usageModelName(row.model, row.client), providerName(row), clientName(row.client), row.model, row.requestId, row.upstreamRequestId]
      .some(value => value != null && String(value).toLowerCase().includes(query))) continue;
    matching.push({ row, time });
  }
  return matching.sort((a, b) => Number(!!b.row.inProgress) - Number(!!a.row.inProgress) || b.time - a.time).map(match => match.row);
}
export function summarizeRequests(rows, group = 'model') {
  const total = emptyStats(), groups = new Map();
  for (const row of rows) {
    add(total, row);
    const modelName = usageModelName(row.model, row.client);
    const name = group === 'provider' ? providerName(row) : modelName;
    if (!groups.has(name)) groups.set(name, { name, providers: new Set(), models: new Set(), ...emptyStats() });
    const entry = groups.get(name); add(entry, row);
    entry.providers.add(providerName(row)); entry.models.add(modelName);
  }
  return { total, groups: [...groups.values()].sort((a, b) => b.calls - a.calls) };
}
export function requestTimeline(rows, range, now = Date.now()) {
  const duration = requestRangeMs(range);
  const start = duration ? now - duration : rows.reduce((start, row) => Math.min(start, Date.parse(row.time)), now - requestRangeMs('hour'));
  const step = (now - start) / 30 || 1;
  const buckets = Array.from({ length: 30 }, (_, i) => ({ time: start + i * step, end: start + (i + 1) * step, ...emptyStats() }));
  for (const row of rows) {
    if (row.inProgress) continue;
    const index = Math.max(0, Math.min(29, Math.floor((Date.parse(row.time) - start) / step)));
    add(buckets[index], row);
  }
  return buckets;
}
