import React, { useLayoutEffect, useRef } from 'react';
import { getRustFrontend } from './rust-frontend.mjs';
import { widgetPlatform } from './widget-platform.mjs';

export function WidgetSurface({ frame, entries, panelRef }) {
  const host = useRef(null);
  const surface = useRef(null);
  useLayoutEffect(() => {
    const { RustWidgetSurface } = getRustFrontend();
    const widget = new RustWidgetSurface(host.current, widgetPlatform, true);
    surface.current = widget;
    panelRef.current = widget.panel;
    return () => {
      panelRef.current = null;
      surface.current = null;
      widget.free();
    };
  }, [panelRef]);
  useLayoutEffect(() => {
    surface.current.receive({ ...frame, rows: entries.map(({ row }) => row) });
  }, [frame, entries]);
  return <div ref={host} style={{ display: 'contents' }} />;
}
