import { usageModelName } from '../core/model-name.mjs';
import { known, emptyStats, requestRangeMs, addRequestStats as add } from '../core/request-stats.mjs';
import { clientName, providerName, requestStatus } from '../core/request-monitor-view.mjs';
export * from '../core/request-monitor-view.mjs';

const STAT_KEYS = Object.keys(emptyStats());
const STAT_COLUMNS = new Map(STAT_KEYS.map((key, index) => [key, index + 1]));
// Rust sums every column. Decode flags by name, independent of their position.
const BOOLEAN_STATS = new Set(Object.entries(emptyStats()).filter(([, value]) => typeof value === 'boolean').map(([key]) => key));
const STATUS_CODES = new Map(['running', 'observed', 'success', 'failed'].map((status, index) => [status, index]));
const ROW_FIELDS = 9;

// Chromium owns date parsing and the model labels shared with the usage page.
// Copy those once per snapshot, keeping request body and detail fields in JS.
export function prepareMonitorRows(wasm, rows) {
  if (!wasm) return null;
  const fields = new Uint32Array(rows.length * ROW_FIELDS);
  const numbers = new Float64Array(rows.length * (STAT_KEYS.length + 1));
  const labels = [], labelIds = new Map(), displayModels = new Map();
  const labelId = value => {
    const existing = labelIds.get(value);
    if (existing !== undefined) return existing;
    const index = labels.length;
    labels.push([value, value.toLowerCase()]);
    labelIds.set(value, index);
    return index;
  };
  let count = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index], time = Date.parse(row.time);
    if (!row.model || !Number.isFinite(time) || row.operation === 'count_tokens') continue;
    const provider = providerName(row), client = row.client || 'unknown';
    const requestId = row.requestId ?? '', upstreamId = row.upstreamRequestId ?? '';
    if (typeof provider !== 'string' || typeof client !== 'string' || typeof row.model !== 'string' ||
        typeof requestId !== 'string' || typeof upstreamId !== 'string') return null;
    let models = displayModels.get(client);
    if (!models) displayModels.set(client, models = new Map());
    let model = models.get(row.model);
    if (!model) models.set(row.model, model = usageModelName(row.model, row.client));
    const field = count * ROW_FIELDS;
    fields[field] = index;
    fields[field + 1] = labelId(provider);
    fields[field + 2] = labelId(model);
    fields[field + 3] = labelId(client);
    fields[field + 4] = labelId(clientName(row.client));
    fields[field + 5] = labelId(row.model);
    fields[field + 6] = labelId(requestId);
    fields[field + 7] = labelId(upstreamId);
    fields[field + 8] = STATUS_CODES.get(requestStatus(row));
    const number = count * (STAT_KEYS.length + 1);
    numbers[number] = time;
    if (row.stats) {
      for (const key in row.stats) {
        if (!Object.hasOwn(row.stats, key)) continue;
        const column = STAT_COLUMNS.get(key);
        if (column === undefined) continue;
        const value = row.stats[key];
        if (BOOLEAN_STATS.has(key) ? value === true : known(value)) numbers[number + column] = +value;
      }
    } else {
      const stats = emptyStats();
      add(stats, row);
      if (typeof stats.liveEstimated !== 'boolean') return null;
      for (let i = 0; i < STAT_KEYS.length; i++) numbers[number + i + 1] = +stats[STAT_KEYS[i]];
    }
    count++;
  }
  try {
    return new wasm.MonitorRows(fields.subarray(0, count * ROW_FIELDS), numbers.subarray(0, count * (STAT_KEYS.length + 1)), labels);
  } catch {
    return null; // Use the JS monitor when the loaded WASM rejects the snapshot.
  }
}

function unpackStats(values) {
  const stats = {};
  for (let i = 0; i < STAT_KEYS.length; i++) {
    const key = STAT_KEYS[i];
    stats[key] = BOOLEAN_STATS.has(key) ? values[i] > 0 : values[i];
  }
  return stats;
}

export function rustMonitorView(wasm, details, archive, rows, options, group, now) {
  if (!details || !archive) return null;
  const filter = { provider: options.provider, client: options.client, status: options.status,
    diagnostics: !!options.diagnostics, search: (options.search || '').trim().toLowerCase() };
  let view;
  try {
    view = wasm.requestMonitorView(details, archive, filter, now, requestRangeMs(options.range), group === 'provider');
  } catch {
    return null;
  }
  return {
    rows: view.indices.map(index => rows[index]),
    summary: {
      total: unpackStats(view.total),
      groups: view.groups.map(({ name, providers, models, stats }) =>
        ({ name, providers: new Set(providers), models: new Set(models), ...unpackStats(stats) })),
    },
    buckets: view.buckets.map(({ time, end, stats }) => ({ time, end, ...unpackStats(stats) })),
  };
}
