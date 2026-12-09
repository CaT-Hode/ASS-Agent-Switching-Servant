import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectLabel, SelectList, SelectTrigger, SelectValue,
} from '@ui-sdk/react/select';
import { ChevronDown } from './icons.jsx';
import { glassHost } from './vendor/liquid-glass/glass-layer';
import { GlassPopupAnchor, GlassPopupSurface, useGlassPopup } from './vendor/liquid-glass/glass-popup';
import './menus.css';

function syncScrollCues(list) {
  const { scrollTop, scrollHeight, clientHeight } = list;
  list.toggleAttribute('data-scroll-above', scrollTop > 1);
  list.toggleAttribute('data-scroll-below', scrollHeight - scrollTop - clientHeight > 1);
}

function ScrollableSelectList({ children }) {
  const list = useRef(null);
  useLayoutEffect(() => syncScrollCues(list.current));
  useLayoutEffect(() => {
    const element = list.current;
    const observer = new ResizeObserver(() => syncScrollCues(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <SelectList ref={list} onScroll={event => syncScrollCues(event.currentTarget)}>
    <span aria-hidden="true" className="ass-select-scroll-cue ass-select-scroll-cue-above"><ChevronDown /></span>
    {children}
    <span aria-hidden="true" className="ass-select-scroll-cue ass-select-scroll-cue-below"><ChevronDown /></span>
  </SelectList>;
}

// Forms and dense toolbars use the shared popup with control sizes, groups,
// and native form validation supplied by their original UI SDK primitives.
export function GlassFormSelect({
  id, label, title, options, value, defaultValue, onValueChange, onOpenChange, onOpenChangeComplete, disabled, required, name,
  placeholder, className = '', triggerClassName = '', 'data-provider-glass': providerGlass, 'aria-describedby': description, visibleLabel = false, renderGlass = true, fillFromCss = false,
}) {
  const [container, setContainer] = useState(null);
  const anchorRef = useCallback(node => setContainer(node?.closest('dialog, [aria-modal="true"]') || null), []);
  const popup = useGlassPopup({ matchWidth: true, tempo: 'quick' });
  const { hostProps, layer } = glassHost(renderGlass, <GlassPopupAnchor popup={popup} />);
  const items = [];
  let itemIndex = 0;
  const option = ({ value, label, disabled }) => <SelectItem key={value} value={value}
    label={label} disabled={disabled} style={{ '--glass-i': itemIndex++ }}>{label}</SelectItem>;
  const choices = options.map(item => {
    if (item.items) {
      items.push({ ...item, type: 'group' });
      return <SelectGroup key={item.label}>
        <SelectGroupLabel>{item.label}</SelectGroupLabel>
        {item.items.map(option)}
      </SelectGroup>;
    }
    items.push(item);
    return option(item);
  });

  return <Select {...{ value, defaultValue, disabled, required, name, placeholder, onOpenChange, onOpenChangeComplete }} items={items}
    onValueChange={next => { if (next !== null) onValueChange?.(next); }}>
    <div className={`ass-form-glass-select ${className}`}>
      <SelectLabel className={visibleLabel ? 'ass-form-select-label' : 'ass-form-select-label visually-hidden'}>{label}</SelectLabel>
      <SelectTrigger ref={anchorRef} id={id} title={title} aria-describedby={description}
        {...hostProps}
        data-provider-glass={providerGlass}
        data-glass-fill={fillFromCss ? '' : undefined} className={`ass-form-select-trigger ${triggerClassName}`}>
        {layer}
        <SelectValue />
        <ChevronDown size={14} aria-hidden="true" />
      </SelectTrigger>
    </div>
    <SelectContent container={container ?? undefined} data-glass-popup="" data-glass-skip="" className="ass-form-select-popup"
      sideOffset={10} alignItemWithTrigger={false}>
      <GlassPopupSurface popup={popup} />
      <ScrollableSelectList>{choices}</ScrollableSelectList>
    </SelectContent>
  </Select>;
}
