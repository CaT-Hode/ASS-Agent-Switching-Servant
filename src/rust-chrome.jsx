import React, { useLayoutEffect, useRef } from "react";
import { createIcon } from "./icons.jsx";
import { cancelThemeReveal } from "./theme.jsx";
import { bindRevealInput } from "./theme-reveal.mjs";
import { observeGlassLens, positionGlassLens } from "./glass-lens.mjs";

export function RustChrome({ runtime, windowChrome, brand, view, service, onNavigate, onManage, onError }) {
  const header = useRef(null);
  const sidebar = useRef(null);
  const chrome = useRef(null);
  const callbacks = useRef(null);
  const { running, port } = service;

  useLayoutEffect(() => { callbacks.current = { onNavigate, onManage, onError }; });
  useLayoutEffect(() => {
    const api = window.ass;
    const report = error => callbacks.current.onError(error?.message || String(error));
    const current = new runtime.AppChrome(sidebar.current, header.current, createIcon,
      page => callbacks.current.onNavigate(page), () => callbacks.current.onManage(),
      action => api.call("window-action", action).catch(report));
    chrome.current = current;
    let mounted = true;
    const cleanups = [];
    const navigation = sidebar.current.querySelector('nav');
    navigation.classList.add('ass-glass-lens');
    cleanups.push(observeGlassLens(navigation));
    if (windowChrome) {
      const update = next => { if (mounted) current.updateWindow(next.maximized, next.focused, next.sequence); };
      cleanups.push(api.onWindowState(update));
      api.call("window-action", "state").then(update).catch(error => { if (mounted) report(error); });
      for (const button of header.current.querySelectorAll(".window-controls button")) {
        cleanups.push(bindRevealInput(button, cancelThemeReveal, { windowControl: true }));
      }
    }
    return () => {
      mounted = false;
      for (const cleanup of cleanups) cleanup();
      chrome.current = null;
      current.free();
    };
  }, [runtime, windowChrome]);

  useLayoutEffect(() => {
    chrome.current.updateSidebar(view, !!running, String(port));
    positionGlassLens(sidebar.current.querySelector('nav'));
  }, [runtime, windowChrome, view, running, port]);

  return <>
    {windowChrome && <header ref={header} className="window-chrome" aria-label="应用顶栏" data-tauri-drag-region>{brand}</header>}
    <aside ref={sidebar} className="sidebar">{!windowChrome && brand}</aside>
  </>;
}
