import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import * as model from '../core/request-widget-view.mjs';

const require = createRequire(import.meta.url);
const { Preferences } = require('../core/preferences.cjs');
const { RequestWidget } = require('../core/request-widget.cjs');

function testPreferences(t, requestWidget = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-widget-preferences-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'preferences.json'), JSON.stringify({ requestWidget }));
  return { preferences: new Preferences(directory), directory };
}

test('new overlay options preserve the legacy widget and merge only supported column flags', t => {
  const { preferences, directory } = testPreferences(t, { enabled: false, width: 380, rows: 3, layoutVersion: 2 });
  assert.equal(preferences.state.requestWidget.showHeatmap, true);
  assert.equal(preferences.state.requestWidget.showUsage, false);
  assert.deepEqual(preferences.state.requestWidget.columns, { provider: true, throughput: true, cache: true, duration: true });
  preferences.update({ requestWidget: { showHeatmap: false, showUsage: true, columns: { cache: false, nonexistent: true } } });
  preferences.update({ requestWidget: { width: 640, rows: 9, showUsage: 'false', columns: { provider: false, duration: 'false' } } });
  const restored = new Preferences(directory).state.requestWidget;
  assert.equal(restored.showHeatmap, false);
  assert.equal(restored.showUsage, true);
  assert.equal(restored.width, 640);
  assert.equal(restored.rows, 3);
  assert.deepEqual(restored.columns, { provider: false, throughput: true, cache: false, duration: true });
});

test('maximum request rows preserve the integer setting and show every current request', t => {
  const { preferences, directory } = testPreferences(t, { enabled: true, rows: model.WIDGET_MAX_ROWS });
  const handlers = new Map(), sent = [], glassLayouts = [];
  const webContents = { isLoading: () => false, send: (_channel, frame) => sent.push(frame) };
  const electron = {
    ipcMain: { handle: (name, callback) => handlers.set(name, callback), on() {} },
    powerMonitor: { on() {}, removeListener() {} },
    nativeTheme: { shouldUseDarkColors: false, on() {}, removeListener() {} },
  };
  const active = Array.from({ length: 12 }, (_, index) => ({ requestId: `active-${index}`, model: `model-${index}`, inProgress: true }));
  const widget = new RequestWidget({ electron, preferences, model,
    read: () => ({ active, history: { rows: [], revision: 0 } }), refreshUsage() {},
  });
  t.after(() => widget.dispose());
  widget.window = { webContents, isDestroyed: () => false, destroy() {} };
  widget.glass = { options: values => glassLayouts.push(values), stats: () => null, stop() {} };

  const unlimited = widget.frame();
  assert.equal(unlimited.rows.length, active.length);
  assert.equal(model.widgetHeight(active.length, model.WIDGET_MAX_ROWS), model.widgetHeight(active.length, active.length));

  widget.configure({ rows: model.WIDGET_MAX_ROWS - 1 });
  assert.equal(sent.at(-1).rows.length, model.WIDGET_MAX_ROWS - 1);
  assert.equal(model.widgetHeight(active.length, model.WIDGET_MAX_ROWS - 1), model.widgetHeight(model.WIDGET_MAX_ROWS - 1, model.WIDGET_MAX_ROWS - 1));

  widget.configure({ rows: model.WIDGET_MAX_ROWS });
  assert.equal(sent.at(-1).rows.length, active.length);
  assert.equal(glassLayouts.at(-1).rows, active.length);
  const restored = new Preferences(directory).state.requestWidget;
  assert.equal(restored.rows, model.WIDGET_MAX_ROWS);
});

test('widget heatmap and summary independently share usage snapshots and reserve footer space', t => {
  const { preferences } = testPreferences(t, { enabled: true, radius: 36 });
  const handlers = new Map(), sent = [], glassLayouts = [];
  const webContents = { isLoading: () => false, send: (_channel, frame) => sent.push(frame) };
  const electron = {
    ipcMain: { handle: (name, callback) => handlers.set(name, callback), on() {} },
    powerMonitor: { on() {}, removeListener() {} },
    nativeTheme: { shouldUseDarkColors: false, on() {}, removeListener() {} },
  };
  let reads = 0, scans = 0;
  const day = new Date(), localDay = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const active = ['a', 'b'].map(requestId => ({ requestId, model: requestId, inProgress: true }));
  const widget = new RequestWidget({ electron, preferences, model,
    read: () => ({ active, history: { rows: [], revision: 0 }, usageUpdatedAt: 'initial',
      readUsage: () => { reads++; return { rows: [{ day: localDay, input: 11, output: 3 }] }; } }),
    refreshUsage: () => scans++,
  });
  t.after(() => widget.dispose());
  widget.window = { webContents, isDestroyed: () => false, destroy() {} };
  widget.glass = { options: values => glassLayouts.push(values), stats: () => null, stop() {} };
  widget.tick();
  const initial = handlers.get('ass-widget:ready')({ sender: webContents });
  assert.equal(initial.heat.cells.length, 24, 'a renderer attaching after the first tick still receives the heatmap');
  assert.equal(initial.usageSummary, undefined);
  assert.deepEqual([reads, scans], [1, 1]);

  widget.configure({ showUsage: true });
  assert.deepEqual(sent.at(-1).usageSummary, { total: 14, input: 11, output: 3 });
  assert.equal(glassLayouts.at(-1).height, model.widgetHeight(2, 5) + 26);
  assert.equal(glassLayouts.at(-1).summaryHeight, 26, 'the footer reserves the summary and the gap when both sections are shown');
  assert.deepEqual([reads, scans], [1, 1]);

  widget.configure({ showHeatmap: false, rows: 1, columns: { cache: false } });
  assert.equal(sent.at(-1).columns.cache, false);
  assert.equal(sent.at(-1).rows.length, 1);
  assert.equal(sent.at(-1).heat, undefined);
  assert.deepEqual(sent.at(-1).usageSummary, { total: 14, input: 11, output: 3 });
  assert.deepEqual([glassLayouts.at(-1).height, glassLayouts.at(-1).heatHeight, glassLayouts.at(-1).sectionGap], [83, 0, 4]);
  assert.equal(glassLayouts.at(-1).summaryHeight, 22);
  widget.lastScan = 0;
  widget.tick();
  assert.deepEqual([reads, scans], [1, 2], 'the summary keeps the existing scan active without the heatmap');

  widget.configure({ showUsage: false });
  assert.equal(sent.at(-1).usageSummary, undefined);
  assert.deepEqual([glassLayouts.at(-1).height, glassLayouts.at(-1).heatHeight, glassLayouts.at(-1).sectionGap], [57, 0, 0]);
  widget.lastScan = 0;
  widget.tick();
  assert.deepEqual([reads, scans], [1, 2]);

  widget.configure({ showHeatmap: true, width: 640 });
  assert.equal(sent.at(-1).heat.cells.length, 24);
  assert.equal(sent.at(-1).columns.cache, false);
  assert.equal(glassLayouts.at(-1).height, model.widgetHeight(1, 1, 640));
  assert.ok(glassLayouts.at(-1).heatHeight > 56, 'wide layouts preserve the full height of square heat cells');
  assert.deepEqual([reads, scans], [2, 3]);
});

test('today totals include untimed tokens and merge only requests after the canonical usage cutoff', () => {
  const now = new Date(2026, 10, 26, 12, 30).getTime();
  const request = (minutes, overrides = {}) => ({ model: 'm', time: new Date(now + minutes * 60000).toISOString(),
    usage: { inputTokens: 5, outputTokens: 2 }, ...overrides });
  const heat = model.todayHeatmap({ updatedAt: new Date(now - 5 * 60000).toISOString(), rows: [
    { day: '2026-11-26', hour: 10, input: 30, output: 7 },
    { day: '2026-11-26', input: 12, output: 4 },
    { day: '2026-11-26', hour: 13, input: 100, output: 20 },
    { day: '2026-11-25', input: 200, output: 100 },
  ] }, [request(-5), request(-2), request(-1, { client: 'diagnostics' }), request(-1, { operation: 'count_tokens' }), request(1)], now);
  assert.deepEqual({ total: heat.total, input: heat.input, output: heat.output, unallocated: heat.unallocated },
    { total: 60, input: 47, output: 13, unallocated: 16 });
  assert.deepEqual(heat.cells[12], { hour: 12, tokens: 7, input: 5, output: 2, level: 2, future: false, current: true });
});

test('widget frames keep legacy request records compatible with the typed renderer', () => {
  const now = Date.now();
  const [row] = new model.WidgetRequests().update([], [{
    requestId: 42, model: 'fixture', time: new Date(now).toISOString(),
    client: true, phase: false, ok: 'false', ms: '1000', error: 5,
  }], now);
  assert.deepEqual([row.id, row.client, row.phase, row.ok, row.ms, row.error], ['42', null, null, null, null, '5']);
});
