import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGlassFastMode } from "./vendor/liquid-glass/glass-layer";

const targetSelector = "[data-provider-glass]";
const reach = 20;
const diagonal = reach / Math.SQRT2;
const probes = [[-reach, 0], [reach, 0], [0, -reach], [0, reach],
  [-diagonal, -diagonal], [diagonal, -diagonal], [-diagonal, diagonal], [diagonal, diagonal]];
const retireAfter = 180;
const activateAfter = 48;
const opticalFallback = "(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)";
const fallbackSnapshot = () => window.matchMedia(opticalFallback).matches;
const noFallback = () => false;
function subscribeFallback(listener) {
  const query = window.matchMedia(opticalFallback);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export const providerGlassPrefix = id => JSON.stringify(id) + ":";
export const providerGlassKey = (id, control) => providerGlassPrefix(id) + control;

// One pointer target per list. The outgoing view survives just long enough to fade.
export function useProviderGlass(enabled = true) {
  const fast = useGlassFastMode();
  const fallback = useSyncExternalStore(subscribeFallback, fallbackSnapshot, noFallback);
  const muted = fast || fallback || !enabled;
  const [pointer, setPointer] = useState(null);
  const [focus, setFocus] = useState(null);
  const [popup, setPopup] = useState(null);
  const [handoff, setHandoff] = useState({ active: null, retiring: null });
  const motion = useRef({ point: null, frame: 0, timer: 0, candidate: null, pressed: null });
  const active = muted ? null : popup ?? pointer ?? focus;

  if (active !== handoff.active) {
    const outgoing = handoff.active ?? handoff.retiring;
    setHandoff({ active, retiring: muted || outgoing === active ? null : outgoing });
  }
  useEffect(() => {
    if (!handoff.retiring || muted) return;
    const retiring = handoff.retiring;
    const timer = setTimeout(() => setHandoff(current =>
      current.retiring === retiring ? { ...current, retiring: null } : current), retireAfter);
    return () => clearTimeout(timer);
  }, [handoff.retiring, muted]);

  const clearMotion = useCallback(() => {
    const m = motion.current;
    cancelAnimationFrame(m.frame);
    clearTimeout(m.timer);
    Object.assign(m, { point: null, frame: 0, timer: 0, candidate: null });
  }, []);
  useEffect(() => clearMotion, [clearMotion]);

  const enter = (event) => {
    if (muted || popup || event.pointerType === "touch") return;
    const scope = event.currentTarget;
    if (!scope.contains(event.target)) return;
    const m = motion.current;
    m.point = { x: event.clientX, y: event.clientY, scope, target: event.target };
    if (m.frame) return;
    m.frame = requestAnimationFrame(() => {
      m.frame = 0;
      const { x, y, scope, target } = m.point;
      m.point = null;
      let marker = hit(scope, target);
      if (!marker) {
        // Check only nearby controls, never every row or card on pointer movement.
        let nearest = reach;
        for (const [dx, dy] of probes) {
          const candidate = hit(scope, document.elementFromPoint(x + dx, y + dy));
          if (!candidate) continue;
          const box = (candidate.closest(".ass-glass-field") || candidate).getBoundingClientRect();
          const distance = Math.hypot(Math.max(box.left - x, x - box.right, 0), Math.max(box.top - y, y - box.bottom, 0));
          if (distance <= nearest) { nearest = distance; marker = candidate; }
        }
      }
      const key = marker?.dataset.providerGlass ?? null;
      if (key === m.candidate) return;
      m.candidate = key;
      clearTimeout(m.timer);
      if (key) m.timer = setTimeout(() => setPointer(key), activateAfter);
      else setPointer(null);
    });
  };
  const leave = useCallback(() => { clearMotion(); setPointer(null); }, [clearMotion]);
  useEffect(() => {
    if (popup || muted) leave();
    if (muted) {
      motion.current.pressed = null;
      setFocus(null);
    }
    if (!enabled) setPopup(null);
  }, [enabled, leave, muted, popup]);

  return {
    events: {
      onPointerMove: enter, onPointerLeave: leave, onPointerCancel: leave,
      onPointerDownCapture: event => {
        const marker = hit(event.currentTarget, event.target);
        if (marker && !popup && !muted && event.pointerType !== "touch") {
          clearMotion();
          const key = marker.dataset.providerGlass;
          motion.current.candidate = key;
          motion.current.pressed = key;
          setFocus(null);
          setPointer(key);
        }
      },
      onFocusCapture: event => {
        const marker = hit(event.currentTarget, event.target);
        if (!muted && marker && event.target.matches(":focus-visible") && marker.dataset.providerGlass !== motion.current.pressed) {
          leave();
          setFocus(marker.dataset.providerGlass);
        }
      },
      onBlurCapture: event => {
        const marker = hit(event.currentTarget, event.target);
        if (!marker || marker.contains(event.relatedTarget)) return;
        const key = marker.dataset.providerGlass;
        if (motion.current.pressed === key) motion.current.pressed = null;
        setFocus(current => current === key ? null : current);
      },
    },
    leave,
    active,
    retiring: muted ? null : handoff.retiring,
    setPopup,
  };
}

function hit(scope, element) {
  const marker = element?.closest?.(targetSelector) ||
    element?.closest?.(".ass-glass-field.provider-glass-control")?.querySelector(targetSelector);
  if (!marker || !scope.contains(marker) || marker.matches(':disabled, [data-disabled], [aria-disabled="true"]')) return null;
  return marker;
}

export function providerGlassProps(key, active, retiring) {
  return {
    "data-provider-glass": key,
    renderGlass: key === active || key === retiring,
    className: "provider-glass-control" + (key === active ? " provider-glass-live" : ""),
  };
}

export function providerPopupProps(key, setPopup) {
  return {
    onOpenChange: open => { if (open) setPopup(key); },
    onOpenChangeComplete: open => {
      if (!open) setPopup(current => current === key ? null : current);
    },
  };
}
