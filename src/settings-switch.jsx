import React from 'react';
import { GlassSwitch } from './glass-switch.jsx';

export function SettingsSwitch({ label, checked, disabled, onChange, describedBy }) {
  return <GlassSwitch label={label} checked={!!checked} disabled={disabled} onChange={onChange}
    describedBy={describedBy} size="lg" className="settings-switch-host" />;
}
