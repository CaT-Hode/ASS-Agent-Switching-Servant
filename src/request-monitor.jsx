import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownLeft, ArrowUpRight, CheckCircle2, ChevronRight, X, Zap, Play, Square } from './icons.jsx';
import { GlassSearchField } from './glass-text-field.jsx';
import { GlassCheckbox } from './glass-checkbox.jsx';
import { usageModelName } from './usage-view.mjs';
import { isNativeObservation, shortVisibleSample } from '../core/request-stats.mjs';
import { Presence } from './surface-motion.jsx';
import { useRustFrontend } from './rust-frontend.jsx';
import { GlassSegments } from './glass-segments.jsx';
import { GlassButton } from './vendor/liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from './vendor/liquid-glass/glass-button-group';
import { GlassSelect } from './vendor/liquid-glass/glass-select';
import './liquid-glass.css';
import { PROTOCOL_NAMES, clientName, providerName, requestKey, phaseName, requestStatus, known, fmt, seconds, monitorRows, summarizeRequests,
  aggregateTps, aggregateEndToEndTps, currentTps, cacheRate, meanTtft, requestTimeline, prepareMonitorRows, rustMonitorView } from './request-monitor-view.mjs';
import './request-monitor.css';
const EMPTY = { rows: [], active: [], archive: [], archived: 0, error: '', limit: 200 };
const PAGESIZE = 25;
const RANGES = [['hour', '近 1 小时'], ['day', '近 24 小时'], ['week', '近 7 天'], ['all', '全部历史']];
const GROUPS = [['requests', '请求明细'], ['model', '模型汇总'], ['provider', '供应商汇总']];
const STATUS_OPTIONS = [
  { value: 'all', label: '所有状态' }, { value: 'running', label: '进行中' },
  { value: 'success', label: '成功' }, { value: 'failed', label: '失败或取消' },
  { value: 'observed', label: '原生已观测' },
];
const filterChoices = (allLabel, choices, current, label = String) => [
  { value: 'all', label: allLabel },
  ...(current !== 'all' && !choices.includes(current) ? [{ value: current, label: `${label(current)} · 暂无记录` }] : []),
  ...choices.map(value => ({ value, label: label(value) })),
];
const percent = value => known(value) ? fmt(value, 1) + '%' : '—';
const time = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
function Trend({ buckets }) {
  const maxCalls = Math.max(1, ...buckets.map(bucket => bucket.calls));
  const useEndToEnd = !buckets.some(bucket => aggregateTps(bucket) !== null) && buckets.some(bucket => aggregateEndToEndTps(bucket) !== null);
  const bucketTps = bucket => useEndToEnd ? aggregateEndToEndTps(bucket) : aggregateTps(bucket);
  const maxTps = Math.max(1, ...buckets.map(bucket => bucketTps(bucket) || 0));
  const scaleY = value => 114 - value / maxTps * 96;
  const lines = []; let line = [];
  for (let i = 0; i < buckets.length; i++) {
    const value = bucketTps(buckets[i]);
    if (value === null) { if (line.length) lines.push(line); line = []; }
    else line.push([i * 24 + 12, scaleY(value)]);
  }
  if (line.length) lines.push(line);
  return <section className="monitor-panel monitor-trend" aria-label="请求与吞吐趋势">
    <header><div><h2>请求与吞吐趋势</h2><p>按请求完成时间统计</p></div>
      <div className="monitor-legend"><span><i />成功</span><span><i className="failed" />失败或取消</span>
        {buckets.some(bucket => bucket.observed > 0) && <span><i className="observed" />原生观测</span>}<span><i className="tps" />{useEndToEnd ? '全程 TPS' : '可见 TPS'}</span></div></header>
    <div className="monitor-chart">
      <span className="monitor-axis-left">{fmt(maxCalls)} 次</span><span className="monitor-axis-right">{fmt(maxTps, 1)} tok/s</span>
      <svg viewBox="0 0 720 130" preserveAspectRatio="none" role="img" aria-label={`当前范围 ${buckets.reduce((n, b) => n + b.calls, 0)} 个请求的数量及 TPS 趋势`}>
        {[18, 66, 114].map(y => <line key={y} x1="0" x2="720" y1={y} y2={y} className="monitor-grid" />)}
        <g className="monitor-bars" key={buckets.some(bucket => bucket.calls) ? 'data' : 'empty'}>{buckets.map((bucket, index) => {
          const passed = bucket.passed / maxCalls * 96, failed = (bucket.completed - bucket.passed) / maxCalls * 96, observed = bucket.observed / maxCalls * 96;
          return <g key={index}><title>{`${new Date(bucket.time).toLocaleString('zh-CN')}–${time(bucket.end)} · ${bucket.calls} 次 · ${useEndToEnd ? '全程 TPS' : '可见 TPS'} ${fmt(bucketTps(bucket), 1)}`}</title>
            <rect x={index * 24 + 4} y={114 - passed} width="16" height={passed} rx="3" className="monitor-bar" />
            {failed > 0 && <rect x={index * 24 + 4} y={114 - passed - failed} width="16" height={failed} rx="2" className="monitor-bar failed" />}
            {observed > 0 && <rect x={index * 24 + 4} y={114 - passed - failed - observed} width="16" height={observed} rx="2" className="monitor-bar observed" />}</g>; })}</g>
        {lines.map((points, index) => <g key={index}><polyline className="monitor-tps-line" points={points.map(p => p.join(',')).join(' ')} />
          {points.map(([x, y]) => <circle key={x} cx={x} cy={y} r="2.5" className="monitor-tps-dot" />)}</g>)}
      </svg>
      <div className="monitor-chart-times">{[0, 14, 29].map(i => <span key={i}>{new Date(buckets[i].time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>)}</div>
    </div>
  </section>;
}
const FAILURE_LAYERS = { local: '本机路由', network: '连接上游', upstream: '上游响应', stream: '响应流', unknown: '未明确' };
function RequestStatus({ row }) {
  const status = requestStatus(row), native = isNativeObservation(row);
  const label = status === 'running' ? native ? '进行中' : phaseName(row) :
    status === 'observed' ? '已观测' : status === 'success' ? '成功' : row.failure?.kind === 'cancelled' ? '已取消' : '失败';
  const title = native ? 'Antigravity 原生活动' : row.failure?.label || row.error || `上游 HTTP ${row.httpStatus ?? '未收到'}`;
  return <span className={`monitor-status ${status}`} title={title}>{label}{!native && <b>{row.httpStatus ?? row.status}</b>}</span>;
}
function RequestDetail({ row, onClose }) {
  const native = isNativeObservation(row);
  const hook = row.observation === 'antigravity-hook' || row.timingSource === 'hook';
  const transcriptTimed = row.timingSource === 'transcript';
  const sourceLabel = row.observation === 'antigravity-hook' ? 'Antigravity Hook' :
    row.timingSource === 'hook' ? 'Antigravity Hook + 本地记录' : 'Antigravity 本地记录';
  return <section className="monitor-panel monitor-detail" aria-label="请求详情">
    <header><div><h2>{usageModelName(row.model, row.client)}</h2><p>{providerName(row)} · {new Date(row.time).toLocaleString('zh-CN', { hour12: false })}</p></div>
      <button className="icon-button" aria-label="关闭请求详情" onClick={onClose}><X size={18} /></button></header>
    <dl>{[
      [native ? '观测 ID' : 'ASS 请求 ID', row.requestId], ['客户端', clientName(row.client)], ['接口协议', PROTOCOL_NAMES[row.protocol] || '未记录'],
      ['原始模型 ID', row.model],
      ...(native ? [['观测来源', sourceLabel], ['上游 HTTP', '未知']] : [
        ['上游请求 ID', row.upstreamRequestId],
        ['上游 HTTP', row.httpStatus ?? '未收到'], ['ASS 状态', row.inProgress ? phaseName(row) : row.status],
      ]),
      ...(row.failure ? [['失败阶段', FAILURE_LAYERS[row.failure.layer]], ['原因', row.failure.label],
        ...(row.failure.code ? [['错误代码', row.failure.code]] : [])] : []),
      ['输入 token', fmt(row.usage?.inputTokens)], ['输出 token', (row.outputEstimated ? '≈ ' : '') + fmt(row.usage?.outputTokens)],
      ['缓存读取', fmt(row.usage?.cacheReadTokens)], ['缓存写入', fmt(row.usage?.cacheWriteTokens)],
      ['推理 token', fmt(row.usage?.reasoningTokens)], ['可见输出 token', (row.tpsEstimated && known(row.visibleTokens) ? '≈ ' : '') + fmt(row.visibleTokens)],
      ['可见输出 TPS', fmt(row.tps, 1) + (shortVisibleSample(row) ? '（短样本）' : '')], ['可见输出接收时长', seconds(row.visibleMs)],
      ['全程吞吐', known(row.endToEndTps) ? fmt(row.endToEndTps, 1) + ' tok/s' : '—'],
      ['首输出延迟', seconds(row.ttftMs)], ['首输出后耗时', seconds(row.generationMs)], [hook ? 'Hook 观察时长' : transcriptTimed ? '步骤观察时长' : '总耗时', seconds(row.ms)],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}</dl>
    {row.error && <p className="monitor-request-error" role="status">{row.error}</p>}
  </section>;
}
export function RequestMonitor({ state, onPreferences }) {
  const [history, setHistory] = useState(EMPTY), [loadError, setLoadError] = useState(''), [paused, setPaused] = useState(false);
  const saved = state.preferences?.requestMonitor;
  const [options, setOptions] = useState(() => ({
    range: saved?.range || 'day', provider: saved?.provider || 'all', client: saved?.client || 'all',
    status: saved?.status || 'all', diagnostics: saved?.diagnostics === true, search: '',
  }));
  const [group, setGroup] = useState(saved?.group || 'requests'), [page, setPage] = useState(0), [selected, setSelected] = useState(null);
  const [now, setNow] = useState(Date.now);
  const archiveRange = paused ? 'all' : options.range;
  const cursor = useRef({}), refresh = useRef(null);
  useEffect(() => {
    let cancelled = false, reading = false;
    const read = async () => {
      if (cancelled || reading || document.hidden) return;
      reading = true;
      try {
        const revision = cursor.current.range === archiveRange ? cursor.current.revision : undefined;
        const next = await window.ass.call('request-monitor', revision, archiveRange);
        if (!cancelled) {
          const changed = revision !== next.revision;
          cursor.current = { revision: next.revision, range: archiveRange };
          const active = next.active?.length ? next.active : EMPTY.active;
          setHistory(current => {
            if (!changed && !active.length && !current.active.length && next.error === current.error) return current;
            return { ...next, rows: next.rows || current.rows, archive: next.archive || current.archive,
              archiveLabels: next.archiveLabels || current.archiveLabels, active };
          });
          setLoadError('');
          const sampledAt = next.now || Date.now();
          // Keep live samples current while letting the idle history chart reuse its totals.
          setNow(current => changed || active.length || Math.abs(sampledAt - current) >= 15000 ? sampledAt : current);
        }
      } catch (error) { if (!cancelled) setLoadError(error.message); }
      finally { reading = false; }
    };
    // Freeze one complete sample so changing the range while paused remains local.
    if (paused) { read(); return () => { cancelled = true; }; }
    refresh.current = read; read();
    const timer = setInterval(read, 1000);
    document.addEventListener('visibilitychange', read);
    return () => { cancelled = true; refresh.current = null; clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [paused, archiveRange]);
  useEffect(() => { refresh.current?.(); }, [state.requestRevision]);
  const wasm = useRustFrontend();
  const allRows = useMemo(() => [...history.active, ...history.rows], [history.active, history.rows]);
  const rustDetails = useMemo(() => prepareMonitorRows(wasm, allRows), [wasm, allRows]);
  const rustArchive = useMemo(() => prepareMonitorRows(wasm, history.archive), [wasm, history.archive]);
  useEffect(() => () => rustDetails?.free(), [rustDetails]);
  useEffect(() => () => rustArchive?.free(), [rustArchive]);
  const { rows, summary, buckets } = useMemo(() => {
    const view = rustMonitorView(wasm, rustDetails, rustArchive, allRows, options, group, now);
    if (view) return view;
    const statsRows = monitorRows([...allRows, ...history.archive], options, now);
    return {
      rows: monitorRows(allRows, options, now),
      summary: summarizeRequests(statsRows, group === 'provider' ? 'provider' : 'model'),
      buckets: requestTimeline(statsRows, options.range, now),
    };
  }, [wasm, rustDetails, rustArchive, allRows, history.archive, options, group, now]);
  const providers = useMemo(() => [...new Set([...(history.archiveLabels?.providers || []), ...allRows.map(providerName)])].sort(), [history.archiveLabels, allRows]);
  const clients = useMemo(() => [...new Set([...(history.archiveLabels?.clients || []), ...allRows.map(row => row.client || 'unknown')])].sort(), [history.archiveLabels, allRows]);
  const selectedRow = selected && allRows.find(row => requestKey(row) === selected);
  const total = summary.total, maxPage = Math.max(0, Math.ceil(rows.length / PAGESIZE) - 1), currentPage = Math.min(page, maxPage);
  const patch = update => {
    if (!paused) setNow(Date.now());
    setOptions(current => ({ ...current, ...update })); setPage(0); setSelected(null);
    if (!Object.hasOwn(update, 'search')) onPreferences?.(update);
  };
  const visibleSummaryTps = currentTps(total);
  const endToEndSummaryTps = visibleSummaryTps === null ? aggregateEndToEndTps(total) : null;
  const metrics = [
    ['请求数', fmt(total.calls), <Activity size={17} />, `${total.running} 个正在处理`],
    ['路由成功率', total.completed ? percent(total.passed / total.completed * 100) : '—', <CheckCircle2 size={17} />, `${fmt(total.passed)} 成功 / ${fmt(total.completed - total.passed)} 失败或取消`],
    [total.running && total.liveTpsSamples ? '并发可见 TPS' : endToEndSummaryTps !== null ? '全程吞吐 TPS' : total.running ? '并发可见 TPS' : '可见输出 TPS',
      fmt(visibleSummaryTps ?? endToEndSummaryTps, 1), <Zap size={17} />,
      total.running && total.liveTpsSamples ? `${total.liveTpsSamples} 个请求的可见接收速率之和 · tok/s` :
        endToEndSummaryTps !== null ? `${total.endToEndSamples} 个请求 · 总输出 ÷ 总耗时 · tok/s` :
          total.running ? '等待可见输出及首秒采样' : `${total.tpsSamples} 个请求 · 文本与工具参数 · tok/s`],
    ['缓存命中率', percent(cacheRate(total)), <ArrowDownLeft size={17} />, `${total.cacheSamples} 个有缓存数据的请求`],
    ['平均首输出', seconds(meanTtft(total)), <ArrowUpRight size={17} />, `${total.ttftSamples} 个流式请求`],
  ];
  return <div className="request-monitor">
    <header className="monitor-heading page-action-bar"><div><h2>请求监控</h2><p>吞吐、缓存与供应商表现，随请求实时更新。</p></div>
      <div className="monitor-live page-actions"><span className={paused ? 'paused' : ''}><i />{paused ? '已暂停刷新' : '实时更新'}</span>
        <GlassButton size="sm" tint={0.12} pull={false} tempo="quick" className="ass-glass-button"
          icon={paused ? <Play aria-hidden="true" /> : <Square aria-hidden="true" />} iconPosition="start"
          onClick={() => setPaused(value => !value)}>{paused ? '继续刷新' : '暂停刷新'}</GlassButton></div></header>
    <div className="monitor-toolbar"><GlassSegments label="监控时间范围" value={options.range} items={RANGES}
      onChange={range => patch({ range })} />
      <span className="monitor-retained">明细 {fmt(history.rows.length)} / {fmt(history.limit)} · 已归档 {fmt(history.archived || 0)} 条</span></div>
    {(loadError || history.error) && <p className="error-box" role="alert">{loadError || history.error}</p>}
    <div className="monitor-kpis">{metrics.map(([label, value, icon, hint]) => <section key={label} className="monitor-kpi" aria-label={label}>
      <div><span>{label}</span>{icon}</div><strong>{value}</strong><small>{hint}</small></section>)}</div>
    <div className="monitor-middle"><Trend buckets={buckets} /><section className="monitor-panel monitor-tokens">
      <header><div><h2>Token 分布</h2><p>{total.usageSamples} / {total.calls} 个请求报告了用量</p></div></header>
      <div><span><ArrowDownLeft size={15} />输入</span><strong>{total.inputSamples ? fmt(total.input) : '—'}</strong></div>
      <div><span><ArrowUpRight size={15} />输出</span><strong>{total.outputSamples ? fmt(total.output) : '—'}</strong></div>
      <div className="monitor-token-track" aria-hidden="true" data-empty={!(total.input + total.output)} key={total.input + total.output ? 'data' : 'empty'}><i style={{ width: `${total.input + total.output ? total.input / (total.input + total.output) * 100 : 0}%` }} /></div>
      <div className="monitor-cache-total"><span>缓存读取 <b>{total.cacheReadSamples ? fmt(total.cacheRead) : '—'}</b></span><span>缓存写入 <b>{total.cacheWriteSamples ? fmt(total.cacheWrite) : '—'}</b></span></div>
    </section></div>
    <section className="monitor-panel monitor-log" aria-label="模型请求记录">
      <div className="monitor-log-heading"><GlassSegments label="监控视图" value={group} items={GROUPS}
        onChange={value => {
          setGroup(value); setPage(0); setSelected(null);
          onPreferences?.({ group: value });
        }} />
        <span className="muted">{fmt(total.calls)} 个请求</span></div>
      <div className="monitor-filters"><GlassSearchField className="monitor-search" aria-label="搜索模型、供应商或请求 ID"
        placeholder="搜索模型、供应商或请求 ID" value={options.search} onValueChange={search => patch({ search })} />
        <GlassSelect label="筛选供应商" className="ass-inline-glass-select monitor-filter-select" tempo="quick"
          value={options.provider} options={filterChoices('所有供应商', providers, options.provider)}
          onValueChange={provider => { if (provider) patch({ provider }); }} />
        <GlassSelect label="筛选客户端" className="ass-inline-glass-select monitor-filter-select" tempo="quick"
          value={options.client} options={filterChoices('所有客户端', clients, options.client, clientName)}
          onValueChange={client => { if (client) patch({ client }); }} />
        <GlassSelect label="筛选请求状态" className="ass-inline-glass-select monitor-filter-select" tempo="quick"
          value={options.status} options={STATUS_OPTIONS} onValueChange={status => { if (status) patch({ status }); }} />
        <GlassCheckbox className="monitor-diagnostics" label="含连接测试" checked={options.diagnostics}
          onChange={diagnostics => patch({ diagnostics })} /></div>
      {!(group === 'requests' ? rows.length : total.calls) ? <div className="monitor-empty"><Activity size={28} /><h3>{allRows.length || history.archive.length ? '没有符合条件的请求' : '等待第一个模型请求'}</h3><p>{allRows.length || history.archive.length ? '调整时间范围或筛选条件查看记录。' : '请求开始后，会在这里实时显示状态、耗时和吞吐。'}</p></div> :
        <div className="monitor-table-scroll">{group === 'requests' ? <table className="monitor-table"><thead><tr>
          {['时间', '模型 / 协议', '供应商 / 客户端', '输入 / 输出', '缓存读取', '可见 TPS', '首输出', '总耗时', '状态'].map(label => <th key={label}>{label}</th>)}</tr></thead><tbody>
          {rows.slice(currentPage * PAGESIZE, (currentPage + 1) * PAGESIZE).map(row => <tr key={requestKey(row)} data-in-progress={row.inProgress || undefined} className={selectedRow && requestKey(selectedRow) === requestKey(row) ? 'selected' : ''}>
            <td><time title={new Date(row.startedAt || row.time).toLocaleString('zh-CN')}>{time(row.startedAt || row.time)}</time></td>
            <td><button className="monitor-model-button" title={row.model} aria-label={`查看 ${usageModelName(row.model, row.client)} 请求详情`} aria-expanded={selectedRow && requestKey(selectedRow) === requestKey(row)} onClick={() => setSelected(selected === requestKey(row) ? null : requestKey(row))}>{usageModelName(row.model, row.client)}<ChevronRight size={12} /></button>
              <small>{row.operation === 'compaction' ? '上下文压缩 · ' : ''}{PROTOCOL_NAMES[row.protocol] || '未记录协议'}</small></td>
            <td><span className="monitor-provider-name" title={providerName(row)}>{providerName(row)}</span><small>{clientName(row.client)}</small></td>
            <td><span>{fmt(row.usage?.inputTokens)}</span><small>{row.outputEstimated ? '≈ ' : ''}{fmt(row.usage?.outputTokens)}</small></td>
            <td><span className={row.usage?.cacheReadTokens > 0 ? 'monitor-cache-hit' : ''}>{fmt(row.usage?.cacheReadTokens)}</span><small>{row.usage?.inputTokens > 0 && known(row.usage?.cacheReadTokens) ? percent(row.usage.cacheReadTokens / row.usage.inputTokens * 100) : '—'}</small></td>
            <td className="monitor-tps-value" title={known(row.tps) ? (shortVisibleSample(row) ? '可见输出接收时长不足一秒，速率仅供参考，不计入汇总' : '可见文本与工具参数 token ÷ 可见输出接收时长；没有独立计时则未知') : known(row.endToEndTps) ? '原生直连请求无 SSE 分段计时，显示全程吞吐（总输出 token ÷ 总耗时）；不计入可见 TPS 汇总' : '没有独立输出计时'}>
              {known(row.tps) ? fmt(row.tps, 1) : known(row.endToEndTps) ? fmt(row.endToEndTps, 1) : '—'}
              {known(row.tps) && (row.tpsEstimated || shortVisibleSample(row))
                ? <small>{[row.tpsEstimated && '估算', shortVisibleSample(row) && '短样本'].filter(Boolean).join(' · ')}</small>
                : !known(row.tps) && known(row.endToEndTps) ? <small>全程</small> : null}
            </td><td>{seconds(row.ttftMs)}</td><td>{seconds(row.ms)}</td>
            <td><RequestStatus row={row} /></td>
          </tr>)}</tbody></table> : <table className="monitor-table monitor-summary-table"><thead><tr>{[group === 'model' ? '模型' : '供应商', group === 'model' ? '供应商' : '模型数', '请求', '路由成功率', '输入 token', '输出 token', '缓存命中率', '可见 TPS', '平均首输出'].map((label, i) => <th key={i}>{label}</th>)}</tr></thead><tbody>
          {summary.groups.map(entry => {
            const visibleRate = currentTps(entry);
            const e2eRate = visibleRate === null ? aggregateEndToEndTps(entry) : null;
            return <tr key={entry.name}><td><strong>{entry.name}</strong></td><td title={[...entry.providers].join('、')}>{group === 'model' ? [...entry.providers].join('、') : entry.models.size}</td>
            <td>{fmt(entry.calls)}{entry.running > 0 && <small>{entry.running} 进行中</small>}</td><td>{entry.completed ? percent(entry.passed / entry.completed * 100) : '—'}</td><td>{entry.inputSamples ? fmt(entry.input) : '—'}</td><td>{entry.outputSamples ? fmt(entry.output) : '—'}</td>
            <td>{percent(cacheRate(entry))}</td>
            <td className="monitor-tps-value" title={visibleRate !== null ? undefined : e2eRate !== null ? `原生或无分段计时请求的全程吞吐汇总（${entry.endToEndSamples} 个请求，总输出 token ÷ 总耗时）` : undefined}>
              {fmt(visibleRate ?? e2eRate, 1)}{visibleRate !== null && entry.running > 0 ? <small>实时 tok/s</small> : e2eRate !== null ? <small>全程</small> : entry.running > 0 ? <small>进行中</small> : null}
            </td>
            <td>{seconds(meanTtft(entry))}</td></tr>;
          })}</tbody></table>}</div>}
      {group === 'requests' && rows.length > PAGESIZE && <footer className="monitor-pagination">
        <span>第 {currentPage + 1} / {maxPage + 1} 页</span>
        <GlassButtonGroup aria-label="请求记录翻页" size="sm" material="clear" tint={0.12} className="ass-glass-actions">
          <GlassButtonGroupItem disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem disabled={currentPage >= maxPage} onClick={() => setPage(currentPage + 1)}>下一页</GlassButtonGroupItem>
        </GlassButtonGroup>
      </footer>}
    </section>
    <Presence>{selectedRow && <RequestDetail row={selectedRow} onClose={() => setSelected(null)} />}</Presence>
    <details className="monitor-method"><summary>指标口径与模型归并</summary><p>进行中请求置顶，每秒刷新。网关耗时从 ASS 收到请求开始，原生 Hook 时长从收到 Hook 开始。路由成功率统计 ASS 路由的已完成请求，原生观测只计入请求数和已记录的用量。</p>
      <p>主要 TPS 为可见文本与工具参数的接收速率。上游明确报告推理 token 数时，从总输出中减去推理量；否则仅按可见内容估算（ASCII 约 4 字符/token，其他字符约 1 字符/token）。估算不写入计费用量。思考、推理摘要及隐藏推理均不计入可见输出。</p>
      <p>已完成请求使用首个至末个可见输出的接收时长，不计首次可见输出前的等待或最后输出后的用量尾包延迟。不同时间收到输出但间隔不足一秒时，明细标为「短样本」，不纳入汇总。单包、非流式或缺少独立计时的数据不测速。汇总以符合条件的成功请求的可见 token 总数除以其接收时长之和。进行中仍需采样一秒，并发卡片为活跃请求接收速率之和。</p>
      <p>全程吞吐为全部输出 token ÷ 请求总耗时，包含等待与推理；原生 Antigravity 请求无 SSE 分段计时时，基于 Hook（PreInvocation → PreToolUse/PostInvocation）或本地步骤时间边界计算全程吞吐并标注「全程」，不混入可见 TPS。两项都是客户端侧指标，不能还原服务端真实解码速度。</p>
      <p>缓存命中率 = 缓存读取 token ÷ 输入 token，只使用报告了缓存数据的请求。Anthropic 输入统一包含缓存读取和写入，缺失字段显示“—”。模型名称沿用 ASS 的最后一级归并，并合并 Gemini / Antigravity 的思维强度后缀（如 `-high` / `-xhigh`），供应商与原始模型 ID 仍单独保留。</p>
      <p>明细最多保留最近 {fmt(history.limit)} 条，超出后按分钟归档统计。趋势、模型与供应商汇总、指标卡片均包含归档，支持时间、模型、供应商、客户端和状态筛选。保留的明细可按 ASS 或上游请求 ID 检索，并查看失败阶段和原因。这里不记录提示词或回答正文。</p></details>
  </div>;
}
