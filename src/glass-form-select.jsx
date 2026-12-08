import React, { useCallback, useState } from 'react';
import {
  Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectLabel, SelectList, SelectTrigger, SelectValue,
} from '@ui-sdk/react/select';
import { ChevronDown } from './icons.jsx';
import { GlassPopupAnchor, GlassPopupSurface, useGlassPopup } from './vendor/liquid-glass/glass-popup';
import './menus.css';

// Forms and dense toolbars use the shared popup with control sizes, groups,
// and native form validation supplied by their original UI SDK primitives.
export function GlassFormSelect({
  id, label, title, options, value, defaultValue, onValueChange, disabled, required, name,
  placeholder, className = '', 'aria-describedby': description, visibleLabel = false,
}) {
  const [container, setContainer] = useState(null);
  const anchorRef = useCallback(node => setContainer(node?.closest('dialog, [aria-modal="true"]') || null), []);
  const popup = useGlassPopup({ matchWidth: true, tempo: 'quick' });
  const items = options.map(item => item.items ? { ...item, type: 'group' } : item);
  let itemIndex = 0;
  const option = ({ value, label, disabled }) => <SelectItem key={value} value={value}
    label={label} disabled={disabled} style={{ '--glass-i': itemIndex++ }}>{label}</SelectItem>;

  return <Select {...{ value, defaultValue, disabled, required, name, placeholder }} items={items}
    onValueChange={next => { if (next !== null) onValueChange?.(next); }}>
    <div className={`ass-form-glass-select ${className}`}>
      <SelectLabel className={visibleLabel ? 'ass-form-select-label' : 'ass-form-select-label visually-hidden'}>{label}</SelectLabel>
      <SelectTrigger ref={anchorRef} id={id} title={title} aria-describedby={description}
        data-glass-host="" className="ass-form-select-trigger">
        <GlassPopupAnchor popup={popup} />
        <SelectValue />
        <ChevronDown size={14} aria-hidden="true" />
      </SelectTrigger>
    </div>
    <SelectContent container={container ?? undefined} data-glass-popup="" data-glass-skip="" className="ass-form-select-popup"
      sideOffset={10} alignItemWithTrigger={false}>
      <GlassPopupSurface popup={popup} />
      <SelectList>{options.map(item => item.items ? <SelectGroup key={item.label}>
        <SelectGroupLabel>{item.label}</SelectGroupLabel>
        {item.items.map(option)}
      </SelectGroup> : option(item))}</SelectList>
    </SelectContent>
  </Select>;
}
