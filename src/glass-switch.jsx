import React, { useLayoutEffect, useRef } from 'react';
import { Switch } from './vendor/liquid-glass/controls/Switch';
import './liquid-glass.css';
import './glass-switch.css';

export function GlassSwitch({ label, checked, onChange, disabled, describedBy, title, size = 'md', className = '', visibleLabel = false }) {
  const host = useRef(null);
  useLayoutEffect(() => {
    const control = host.current?.querySelector('[role="switch"]');
    if (control) {
      control.setAttribute('aria-label', label);
      if (describedBy) control.setAttribute('aria-describedby', describedBy);
      else control.removeAttribute('aria-describedby');
    }
  }, [label, describedBy]);
  return <span ref={host} className={`ass-glass-switch ${className}`} title={title}>
    <Switch label={visibleLabel ? label : ''} {...{ checked, onChange, disabled, size }} color="#397257" />
  </span>;
}
