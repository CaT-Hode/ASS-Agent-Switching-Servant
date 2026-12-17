import React, { useId } from 'react';
import { GlassFormSelect } from './glass-form-select.jsx';
import { GlassSegments } from './glass-segments.jsx';
import { GlassSearchField } from './glass-text-field.jsx';
import { AssButton } from './ass-button.jsx';
import { SettingsSwitch } from './settings-switch.jsx';
import { BellRing, RotateCcw } from './icons.jsx';
import { notify } from './notifications.jsx';
import { WIDGET_GLASS_CLEAR, WIDGET_GLASS_DEFAULTS } from '../core/request-widget-view.mjs';
import './settings-glass.css';

const presets = [
  ['full', '完整', '开启实时折射，可单独调节高光、弹性和通知波纹。'],
  ['soft', '轻柔', '保留实时折射，减轻光线和动作。'],
  ['fast', '流畅', '使用静态玻璃，减少日常图形开销。'],
];
const presetItems = presets.map(([value, label]) => [value, label]);
const interactions = [
  ['pointerLight', '指针高光', '鼠标靠近或点击玻璃时，高光会跟随指针。', '固定光泽'],
  ['buttonMotion', '按钮弹性', '控制按钮悬停、按住拖动和松手时的回弹。', '关闭弹性'],
];
const widgetStyles = [
  { value: 'clear', label: '清透', ...WIDGET_GLASS_CLEAR },
  { value: 'balanced', label: '均衡', ...WIDGET_GLASS_DEFAULTS },
  { value: 'pronounced', label: '折射明显', bezelWidth: 28, distortion: 68 },
];
const defaultOptions = { pointerLight: 'auto', buttonMotion: 'auto', notificationRipple: true };

function GlassSetting({ label, detail, children }) {
  const id = useId();
  return <div className="settings-row">
    <div className="settings-row-copy"><strong>{label}</strong><p id={id}>{detail}</p></div>
    <div className="settings-row-control">{children(id)}</div>
  </div>;
}

export function GlassSettings({ preferences, widget, remember, act, busy, openWidget }) {
  const preset = preferences.glassEffects ?? 'full';
  const options = { ...defaultOptions, ...preferences.glassOptions };
  const { bezelWidth = WIDGET_GLASS_DEFAULTS.bezelWidth, distortion = WIDGET_GLASS_DEFAULTS.distortion } = widget;
  const widgetStyle = widgetStyles.find(style => style.bezelWidth === bezelWidth && style.distortion === distortion);
  const change = (key, value) => remember({ glassOptions: { [key]: value } });
  const applyWidgetStyle = value => {
    const style = widgetStyles.find(option => option.value === value);
    if (!style) return;
    const { bezelWidth, distortion } = style;
    act('widget-settings', () => window.ass.call('request-widget', { bezelWidth, distortion }));
  };
  const appChanged = preset !== 'full' || !options.notificationRipple || options.pointerLight !== 'auto' || options.buttonMotion !== 'auto';
  return <div className="settings-glass">
    <div className="settings-glass-grid">
      <div className="settings-glass-options">
        <section aria-label="整体效果">
          <div className="settings-group-heading">
            <h4>整体效果</h4>
            <AssButton icon={<RotateCcw />} pull={false} disabled={!appChanged}
              onClick={() => remember({ glassEffects: 'full', glassOptions: defaultOptions })}>恢复应用内默认</AssButton>
          </div>
          <div className="settings-card">
            <GlassSetting label="效果风格" detail={presets.find(([value]) => value === preset)?.[2]}>
              {() => <GlassSegments label="效果风格" value={preset} items={presetItems}
                onChange={glassEffects => remember({ glassEffects })} />}
            </GlassSetting>
          </div>
        </section>
        <section className="settings-group" aria-label="应用内互动">
          <div className="settings-group-heading"><h4>应用内互动</h4></div>
          <div className="settings-card">
            {interactions.map(([key, label, detail, off]) =>
              <GlassSetting key={key} label={label} detail={preset === 'fast' ? '切换到完整或轻柔后，这个选项会生效。' : detail}>
                {describedBy => <GlassFormSelect label={label} value={options[key]} aria-describedby={describedBy}
                  disabled={preset === 'fast'} options={[
                    { value: 'auto', label: '随整体效果' },
                    { value: 'gentle', label: '更轻微' },
                    { value: 'off', label: off },
                  ]} onValueChange={value => change(key, value)} />}
              </GlassSetting>)}
            <GlassSetting label="通知波纹" detail="开启时，通知出现会带起一层短暂的水波。系统要求减少动态效果时会暂停。">
              {describedBy => <SettingsSwitch label="通知波纹" describedBy={describedBy}
                checked={options.notificationRipple}
                onChange={value => change('notificationRipple', value)} />}
            </GlassSetting>
          </div>
        </section>
        <section className="settings-group" aria-label="悬浮窗玻璃">
          <div className="settings-group-heading">
            <h4>悬浮窗玻璃</h4>
            <AssButton icon={<RotateCcw />} pull={false}
              disabled={!!busy || widgetStyle?.value === 'balanced'} onClick={() => applyWidgetStyle('balanced')}>恢复默认折射</AssButton>
          </div>
          <div className="settings-card">
            <GlassSetting label="背景折射" detail={widgetStyle?.value === 'clear' ? '清透使用透明层，停用桌面背景采样。' : preset === 'fast' ? '流畅模式会暂停实时折射，切换风格后恢复这里的选择。' : '调整经过悬浮窗边缘时，背后的图案弯曲得有多明显。'}>
              {describedBy => <GlassFormSelect label="悬浮窗背景折射" aria-describedby={describedBy} disabled={!!busy}
                value={widgetStyle?.value ?? 'custom'} options={[
                  ...(!widgetStyle ? [{ value: 'custom', label: '自定', disabled: true }] : []),
                  ...widgetStyles,
                ]} onValueChange={applyWidgetStyle} />}
            </GlassSetting>
            <GlassSetting label="悬浮窗预览与细调" detail="查看桌面效果，或单独调整折射边缘宽度。">
              {() => <AssButton pull={false} onClick={openWidget}>打开悬浮窗设置</AssButton>}
            </GlassSetting>
          </div>
        </section>
      </div>
      <aside className="settings-card settings-glass-preview" aria-label="玻璃互动预览">
        <header><h4>互动预览</h4><p>将鼠标移到控件旁，或按住按钮轻轻拖动。</p></header>
        <div className="settings-glass-preview-stage">
          <GlassSearchField aria-label="试用搜索框" placeholder="试着输入几个字" />
          <AssButton size="md" icon={<BellRing />}
            onClick={() => notify({ message: '这是一条液态玻璃示例通知。' })}>预览通知</AssButton>
        </div>
      </aside>
    </div>
  </div>;
}
