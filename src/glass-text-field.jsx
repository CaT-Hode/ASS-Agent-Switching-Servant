import React from 'react';
import { Search } from './icons.jsx';
import { GlassInput } from './vendor/liquid-glass/glass-input';
import './liquid-glass.css';
import './glass-text-field.css';

const fieldOptics = {
  shadow: 0.26, shadowSoftness: 1.4, shadowOffset: 0.7, shadowFlush: false,
  clearBlur: 0, clearBlurEdge: 0.35,
  inner: 0.16, reflection: 0.14, caustic: 0.14, rim: 0.52, mirror: 0.13,
  dark: { tint: 0.10 },
};

export function GlassTextField({ className = '', inputClassName = '', ...props }) {
  return <GlassInput size="md" tint={0.10} blur={0} clearable={false} optics={fieldOptics}
    className={`w-full ass-glass-field ${className}`} inputClassName={`ass-glass-input ${inputClassName}`}
    {...props} />;
}

export function GlassSearchField({ className = '', clearLabel = '清除搜索', ...props }) {
  return <GlassTextField type="search" clearable clearLabel={clearLabel} shake={false}
    start={<Search aria-hidden="true" />} className={`ass-glass-search ${className}`} {...props} />;
}
