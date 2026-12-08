import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createIcon } from "./icons.jsx";
import { cancelThemeReveal } from "./theme.jsx";
import { bindRevealInput } from "./theme-reveal.mjs";
import { GlassLens } from "./vendor/liquid-glass/glass-lens";

export function RustChrome({ runtime, windowChrome, brand, view, service, onNavigate, onManage, onError }) {
  const header = useRef(null);
  const sidebar = useRef(null);
  const chrome = useRef(null);
  const callbacks = useRef(null);
  const highlight = useRef(null);
  const [navigation, setNavigation] = useState(null);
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
    const nav = sidebar.current.querySelector('nav');
    nav.classList.add('ass-glass-nav');
    for (const button of nav.querySelectorAll('button')) button.setAttribute('data-glass-nav-option', '');
    highlight.current = document.createElement('span');
    highlight.current.setAttribute('aria-hidden', 'true');
    highlight.current.setAttribute('data-glass-highlight', '');
    setNavigation(nav);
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
    const selected = sidebar.current.querySelector('nav [aria-current="page"]');
    if (!selected) highlight.current.remove();
    else if (selected !== highlight.current.parentElement) selected.prepend(highlight.current);
  }, [runtime, windowChrome, view, running, port]);

  return <>
    {windowChrome && <header ref={header} className="window-chrome" aria-label="应用顶栏" data-tauri-drag-region>{brand}</header>}
    <aside ref={sidebar} className="sidebar">{!windowChrome && brand}</aside>
    {navigation && createPortal(<GlassLens value={view} orientation="vertical" optionSelector="[data-glass-nav-option]" />, navigation)}
  </>;
}
