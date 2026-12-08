import React from 'react';
import { GlassTabs } from './vendor/liquid-glass/glass-tabs';
import './liquid-glass.css';
import './glass-segments.css';

export function GlassSegments({ label, value, items, onChange, className = '' }) {
  return <GlassTabs
    aria-label={label}
    className={`glass-segments ${className}`}
    highlightClassName="glass-segments-highlight"
    value={value}
    onValueChange={onChange}
    options={items.map(([option, content]) => ({ value: option, label: content }))}
  />;
}
