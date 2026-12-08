import React from 'react';
import { AssButton } from './ass-button.jsx';
import { RefreshCw } from './icons.jsx';

export function AssRefreshButton({
  busy = false,
  disabled = false,
  size = 32,
  iconSize = 15,
  className = '',
  style,
  'aria-disabled': ariaDisabled,
  ...props
}) {
  const icon = <RefreshCw size={iconSize} aria-hidden="true" />;
  return <AssButton
    pendingAnnouncement="正在刷新"
    {...props}
    busy={busy}
    disabled={disabled || ariaDisabled === true || ariaDisabled === 'true'}
    focusableWhenDisabled={!disabled && ariaDisabled != null}
    className={`ass-refresh-button ${className}`}
    style={{ ...style, '--ass-refresh-size': `${size}px`, '--ass-refresh-icon-size': `${iconSize}px` }}
    icon={icon}
    busyIcon={icon}
  />;
}
