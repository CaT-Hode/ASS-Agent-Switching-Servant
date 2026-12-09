import React from 'react';
import { Checkbox } from './vendor/liquid-glass/controls/Checkbox';
import './glass-checkbox.css';

export function GlassCheckbox({ className = '', title, ...props }) {
  return <div className={`ass-glass-checkbox ${className}`} title={title}>
    <Checkbox size="sm" color="#397257" {...props} />
  </div>;
}
