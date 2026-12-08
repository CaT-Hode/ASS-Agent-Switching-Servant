import { WIDGET_QUOTA_HEIGHT, WIDGET_ROW_HEIGHT, WIDGET_ROW_INLINE_PADDING, WIDGET_USAGE_HEIGHT,
  widgetColumnTracks, widgetContentInsets, widgetHeatRadius, widgetVisibleColumns } from '../core/request-widget-view.mjs';
import { clientName } from './request-monitor-view.mjs';
import { quotaPeriod } from './usage-period.mjs';
import './usage-meter.css';
import './widget-surface.css';

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const tokenCount = new Intl.NumberFormat('zh-CN');
const resetDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const rowAnimations = new WeakMap(), panelAnimations = new WeakMap();
const easing = 'cubic-bezier(.22,1,.36,1)';
const quotaVisibility = new IntersectionObserver(entries => {
  for (const entry of entries) entry.target.classList.toggle('visible', entry.isIntersecting);
});

function animateRow(row, exiting, entered) {
  const cancel = rowAnimations.get(row);
  cancel?.();
  const reduced = reducedMotion.matches;
  const style = getComputedStyle(row);
  const from = entered ? { transform: style.transform, opacity: style.opacity }
    : { transform: reduced ? 'none' : 'translateX(-24px) scale(.955)', opacity: 0 };
  const keyframes = [from];
  if (!exiting && !reduced) keyframes.push({ transform: 'translateX(2.5px) scale(1.006)', opacity: 1, offset: .68 });
  keyframes.push(exiting ? { transform: reduced ? 'none' : 'translateX(36px) scale(.96)', opacity: 0 }
    : { transform: 'none', opacity: 1 });
  const animation = row.animate(keyframes, { duration: reduced ? 0 : exiting ? 260 : 380,
    easing: exiting ? 'cubic-bezier(.4,0,.2,1)' : easing, fill: 'both' });
  let timer;
  if (exiting) {
    const done = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      row.dispatchEvent(new Event('ass-row-exit', { bubbles: true }));
    };
    timer = setTimeout(done, reduced ? 40 : 420);
    animation.finished.then(done, () => {});
  }
  rowAnimations.set(row, () => {
    clearTimeout(timer);
    timer = undefined;
    try { animation.commitStyles(); } catch {}
    animation.cancel();
    rowAnimations.delete(row);
  });
}

function animatePanel(panel, growing) {
  if (reducedMotion.matches) return;
  const scale = (x, y, offset) => ({ transform: `scaleX(${x}) scaleY(${y})`, offset });
  const pulse = growing ? [scale(.987, 1.016, .28), scale(1.006, .994, .66)]
    : [scale(1.013, .986, .30), scale(.996, 1.005, .68)];
  panelAnimations.get(panel)?.cancel();
  panelAnimations.set(panel, panel.animate([scale(1, 1, 0), ...pulse, scale(1, 1, 1)], { duration: 360, easing }));
}

export const widgetPlatform = {
  geometry(radius, columns, widths) {
    const { top, horizontal, bottom } = widgetContentInsets(radius);
    return { padding: `${top}px ${horizontal}px ${bottom}px`, heatRadius: widgetHeatRadius(radius),
      inlinePadding: WIDGET_ROW_INLINE_PADDING, tracks: widgetColumnTracks(widgetVisibleColumns(columns), widths),
      rowHeight: WIDGET_ROW_HEIGHT, usageHeight: WIDGET_USAGE_HEIGHT, quotaHeight: WIDGET_QUOTA_HEIGHT };
  },
  clientName, compact: value => compact.format(value), tokenCount: value => tokenCount.format(value),
  fixed: (value, digits) => value.toFixed(digits),
  date(value) { const time = Date.parse(value); return Number.isFinite(time) ? resetDate.format(time) : ''; },
  quotaPeriod: (id, label) => quotaPeriod({ id, label }),
  watchQuota: node => quotaVisibility.observe(node),
  unwatchQuota: node => quotaVisibility.unobserve(node),
  animateRow, animatePanel,
  cancelRow: node => rowAnimations.get(node)?.(),
  cancelPanel: node => panelAnimations.get(node)?.cancel(),
  showPopover: node => node.showPopover(),
  layout: count => window.requestWidget.layout(count),
  drag: active => active ? window.requestWidget.drag() : window.requestWidget.endDrag(),
  hide: () => window.requestWidget.hide(),
};
