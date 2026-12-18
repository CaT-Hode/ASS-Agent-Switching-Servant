import React, { useId, useState } from 'react';
import { Activity, Download, Folder, Info, Layers3, Monitor, Settings2, Upload } from './icons.jsx';
import { ThemeControl } from './theme.jsx';
import { Updates } from './updates.jsx';
import { ExportConfigDialog } from './config-export.jsx';
import { SettingsSwitch } from './settings-switch.jsx';
import { SettingsRange } from './settings-range.jsx';
import { ClientSettings } from './settings-client.jsx';
import { SettingsWidgetPreview } from './settings-widget-preview.jsx';
import { ActionMenu } from './menus.jsx';
import { GlassFormSelect } from './glass-form-select.jsx';
import { GlassSettings } from './settings-glass.jsx';
import { AssButton } from './ass-button.jsx';
import { GlassLens } from './vendor/liquid-glass/glass-lens';
import { WIDGET_GLASS_DEFAULTS, WIDGET_GLASS_LIMITS, WIDGET_MAX_RADIUS, WIDGET_MAX_ROWS, widgetWidth, widgetWidthSetting } from '../core/request-widget-view.mjs';
import './settings.css';

const sections = [
  ['general', '常规', Settings2], ['glass', '液态玻璃', Layers3], ['widget', '请求悬浮窗', Activity], ['clients', '客户端', Monitor],
  ['data', '用量与数据', Folder], ['updates', '版本与更新', Info],
];

export function SettingsRow({ label, detail, children }) {
  return <div className="settings-row">
    <div className="settings-row-copy"><strong>{label}</strong>{detail && <p>{detail}</p>}</div>
    <div className="settings-row-control">{children}</div>
  </div>;
}

function SwitchRow({ label, detail, ...props }) {
  const id = useId();
  return <SettingsRow label={label} detail={detail && <span id={id}>{detail}</span>}>
    <SettingsSwitch label={label} describedBy={detail ? id : undefined} {...props} />
  </SettingsRow>;
}

function NumberOptions({ label, value, values, format = String, onChange, disabled }) {
  const options = [...new Set([...values, value])].sort((a, b) => a - b);
  return <GlassFormSelect className="settings-select" label={label} value={String(value)} disabled={disabled}
    options={options.map(option => ({ value: String(option), label: format(option) }))}
    onValueChange={option => onChange(Number(option))} />;
}

const columns = [
  ['provider', '供应商', '显示实际处理请求的供应商或订阅来源。'],
  ['harness', '客户端（Harness）', '显示发起请求的客户端名称。'],
  ['throughput', '可见输出 TPS', '显示文本和工具参数的接收速率。'],
  ['cache', '缓存命中率', '显示缓存读取占输入的比例。'],
  ['duration', '请求耗时', '进行中的请求显示实时耗时。'],
];

const widgetRanges = [
  { key: 'width', label: '窗口宽度', min: widgetWidth(320), max: widgetWidth(640), unit: 'DIP', fallback: 340 },
  { key: 'radius', label: '窗口圆角', min: 8, max: WIDGET_MAX_RADIUS, unit: 'DIP', fallback: WIDGET_MAX_RADIUS },
  { key: 'rows', label: '最多请求行数', min: 1, max: WIDGET_MAX_ROWS, unit: '行', fallback: 5,
    formatValue: value => value >= WIDGET_MAX_ROWS ? '∞' : String(value) },
];
const glassRanges = [
  { key: 'bezelWidth', label: '折射边缘宽度', unit: 'DIP' },
  { key: 'distortion', label: '背景扭曲幅度', unit: '%' },
].map(range => {
  const [min, max] = WIDGET_GLASS_LIMITS[range.key];
  return { ...range, min, max, fallback: WIDGET_GLASS_DEFAULTS[range.key] };
});

function WidgetSettings({ widget, quotaChoices, theme, glassEffects, act, busy }) {
  const [draft, setDraft] = useState(null);
  const configure = patch => act('widget-settings', () => window.ass.call('request-widget', patch));
  const disabled = !!busy;
  const quotaIds = widget.quotaBars || [];
  const quotaBars = quotaIds.map(id => quotaChoices.find(choice => choice.id === id) || { label: 'Quota Unavailable', remainingPercent: null });
  const renderRanges = ranges => ranges.map(({ key, fallback, ...range }) => {
    const value = widget[key] ?? fallback;
    const patch = next => ({ [key]: key === 'width' ? widgetWidthSetting(next) : next });
    return <div key={key} className="settings-row settings-widget-range-row">
      <div className="settings-row-copy"><strong>{range.label}</strong></div>
      <SettingsRange {...range} value={key === 'width' ? widgetWidth(value) : value} disabled={disabled}
        onPreview={next => setDraft(next === null ? null : patch(next))} onCommit={next => configure(patch(next))} />
    </div>;
  });
  return <div className="settings-widget-layout">
    <div className="settings-widget-options">
      <div className="settings-card">
        <SwitchRow label="显示请求悬浮窗" detail="在桌面置顶显示进行中和近期完成的请求。可拖动，按 Esc 隐藏。"
          checked={widget.enabled} disabled={disabled} onChange={enabled => configure({ enabled })} />
        {widget.error && <p role="status" className="settings-card-message">{widget.error}</p>}
      </div>
      <section className="settings-group" aria-label="悬浮窗外观">
        <div className="settings-group-heading"><h4>外观</h4>
          <AssButton pull={false} disabled={disabled}
            onClick={() => configure({ rows: 5, width: 340, radius: WIDGET_MAX_RADIUS, ...WIDGET_GLASS_DEFAULTS })}>恢复默认外观</AssButton>
        </div>
        <div className="settings-card">{renderRanges(widgetRanges)}</div>
      </section>
      <section className="settings-group" aria-label="液态玻璃">
        <div className="settings-group-heading"><h4>液态玻璃</h4></div>
        <div className="settings-card">{renderRanges(glassRanges)}</div>
      </section>
      <section className="settings-group" aria-label="悬浮窗显示内容">
        <div className="settings-group-heading"><h4>显示内容</h4></div>
        <div className="settings-card">
          {columns.map(([key, label, detail]) => <SwitchRow key={key} label={label} detail={detail}
            checked={widget.columns?.[key] ?? (key !== 'harness')} disabled={disabled} onChange={value => configure({ columns: { [key]: value } })} />)}
          <SwitchRow label="今日 Token 热力图" detail="按小时显示今天的 Token 用量。"
            checked={widget.showHeatmap !== false} disabled={disabled} onChange={showHeatmap => configure({ showHeatmap })} />
          <SwitchRow label="今日 Token 汇总" detail="显示今日总量、输入和输出，可独立于热力图开启。"
            checked={widget.showUsage} disabled={disabled} onChange={showUsage => configure({ showUsage })} />
        </div>
      </section>
      <section className="settings-group" aria-label="悬浮窗订阅额度条">
        <div className="settings-group-heading"><h4>订阅额度条</h4></div>
        <div className="settings-card">
          {[0, 1].map(index => {
            const label = `额度条 ${index + 1}`, current = quotaIds[index] || '';
            const detail = !quotaChoices.length ? '账户与额度中有可用订阅窗口后即可选择。'
              : index === 0 ? '显示在热力图下方。' : undefined;
            return <div key={index} className="settings-row settings-widget-quota-row">
              <div className="settings-row-copy"><strong>{label}</strong>{detail && <p>{detail}</p>}</div>
              <GlassFormSelect className="settings-select" value={current} label={label}
                disabled={disabled || (!quotaChoices.length && !current) || (index === 1 && !quotaIds[0])}
                options={[
                  { value: '', label: '不显示' },
                  ...(current && !quotaChoices.some(choice => choice.id === current) ? [{ value: current, label: '原选择暂不可用' }] : []),
                  ...quotaChoices.filter(choice => choice.id !== quotaIds[1 - index]).map(choice => ({ value: choice.id, label: choice.label })),
                ]}
                onValueChange={value => {
                  const next = [...quotaIds];
                  next[index] = value;
                  configure({ quotaBars: next.filter(Boolean) });
                }} />
            </div>;
          })}
        </div>
      </section>
    </div>
    <SettingsWidgetPreview widget={draft ? { ...widget, ...draft } : widget} {...{ quotaBars, theme, disabled, glassEffects }}
      onColumnWidths={columnWidths => configure({ columnWidths })} />
  </div>;
}

export function Settings({ state, act, busy, section, setSection, remember }) {
  const [exportOpen, setExportOpen] = useState(false);
  const preferences = state.preferences;
  const glassEffects = preferences.glassEffects ?? 'full';
  const current = sections.find(([id]) => id === section) || sections[0];
  return <div className="settings-page">
    <header className="settings-heading"><h2>设置</h2></header>
    <div className="settings-layout">
      <nav aria-label="设置分类" className="settings-navigation ass-glass-nav">
        <GlassLens value={current[0]} orientation="vertical" optionSelector="[data-glass-nav-option]" />
        {sections.map(([id, label, Icon]) => <button type="button" key={id} data-glass-nav-option
          aria-current={id === current[0] ? 'page' : undefined} onClick={() => setSection(id)}>
          {id === current[0] && <span data-glass-highlight aria-hidden="true" />}
          <Icon size={17} aria-hidden="true" /><span>{label}</span>
        </button>)}
      </nav>
      <section className="settings-section" aria-labelledby="settings-section-heading">
        <h3 id="settings-section-heading">{current[1]}</h3>
        {section === 'general' && <div className="settings-card">
          <SettingsRow label="主题" detail="选择浅色、跟随系统或深色。">
            <ThemeControl value={preferences.theme} onChange={theme => remember({ theme })} />
          </SettingsRow>
          <SettingsRow label="液态玻璃" detail="调整玻璃的折射、高光和互动方式。">
            <AssButton onClick={() => setSection('glass')}>打开设置</AssButton>
          </SettingsRow>
          <SwitchRow label="开机启动" detail="登录 Windows 后在后台启动 ASS。"
            checked={state.autoStart} disabled={!!busy} onChange={value => act('auto', () => window.ass.call('autostart', value))} />
        </div>}
        {section === 'glass' && <GlassSettings {...{ preferences, act, busy, remember }}
          widget={state.requestWidget || preferences.requestWidget || {}} openWidget={() => setSection('widget')} />}
        {section === 'widget' && <WidgetSettings widget={state.requestWidget || preferences.requestWidget || {}}
          quotaChoices={state.widgetQuotaChoices || []} theme={preferences.theme} {...{ act, busy, glassEffects }} />}
        {section === 'clients' && <ClientSettings {...{ state, busy, act }} />}
        {section === 'data' && <>
          <div className="settings-card">
            <SettingsRow label="应用内低额度提醒" detail="按最近 15 分钟内的有效查询，在账户额度卡上显示提醒。">
              <NumberOptions label="应用内低额度提醒阈值" value={preferences.quotaMonitor?.lowThreshold || 0}
                values={[0, 5, 10, 15, 20, 25, 30, 40, 50]} format={n => n ? `剩余 ≤ ${n}%` : '关闭'}
                disabled={!!busy} onChange={lowThreshold => act('quota-monitor', () => window.ass.call('ui-preferences', { quotaMonitor: { lowThreshold } }))} />
            </SettingsRow>
          </div>
          <section className="settings-group" aria-label="配置文件">
            <div className="settings-group-heading"><h4>配置文件</h4></div>
            <div className="settings-card">
              <SettingsRow label="供应商配置" detail="在本机导入或导出 API 供应商与模型。导出默认移除密钥。">
                <ActionMenu label="供应商配置操作" disabled={!!busy} items={[
                  { label: '导入配置', icon: Upload, action: () => act('import', () => window.ass.call('import')) },
                  { label: '导出配置', icon: Download, action: () => setExportOpen(true) },
                ]} />
              </SettingsRow>
              <SettingsRow label="ASS 数据目录" detail={<code className="settings-path">{state.dataDir}</code>}>
                <AssButton icon={<Folder />} disabled={!!busy} onClick={() => act('data', () => window.ass.call('open-data'))}>
                  打开数据目录</AssButton>
              </SettingsRow>
            </div>
          </section>
          {exportOpen && <ExportConfigDialog onClose={() => setExportOpen(false)} />}
        </>}
        {section === 'updates' && <>
          <div className="settings-card">
            <SwitchRow label="自动检查更新" detail="检查已发布的 ASS 版本。" disabled={!!busy}
              checked={state.updates.automatic} onChange={automatic => act('update-preferences', () => window.ass.call('update-preferences', { automatic }))} />
            <SwitchRow label="包含预览版本" detail="同时检查测试版本。" disabled={!!busy}
              checked={state.updates.includePreview} onChange={includePreview => act('update-preferences', () => window.ass.call('update-preferences', { includePreview }))} />
          </div>
          <Updates {...{ state, act, busy }} />
        </>}
      </section>
    </div>
  </div>;
}
