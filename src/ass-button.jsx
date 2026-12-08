import React from 'react';
import { Loader2 } from './icons.jsx';
import { GlassButton } from './vendor/liquid-glass/glass-button';
import './liquid-glass.css';
import './ass-button.css';

const spinner = <Loader2 data-glass-spin />;

export function AssButton({ primary, busy, disabled, icon, busyIcon = spinner, className = '', ...props }) {
  return <GlassButton
    material={primary ? 'tinted' : 'clear'}
    size="sm"
    tint={0.14}
    tempo="quick"
    iconPosition="start"
    {...props}
    className={`ass-glass-button ass-action-button${primary ? ' ass-glass-primary' : ''} ${className}`}
    icon={busy ? busyIcon : icon}
    aria-busy={busy ? true : props['aria-busy']}
    disabled={Boolean(busy || disabled)}
  />;
}
