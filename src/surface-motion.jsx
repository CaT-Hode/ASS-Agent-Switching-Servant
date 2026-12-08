import React, { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

// The documented Dialog and Toast settle on the same damped spring.
export const glassSurfaceSpring = 'linear(0,.094,.303,.54,.752,.914,1.02,1.076,1.094,1.089,1.07,1.048,1.027,1.011,1,.993,.991,.991,.993,.995,1)';

let active = null, generation = 0;
// Capture outgoing pixels instead of retaining obsolete React pages. Inputs
// commit once, rapid navigation cancels old snapshots, background refreshes do
// not call this helper, and theme reveal keeps ownership of its own transition.
export function transitionUI(commit, { direction = 'fade' } = {}) {
  const root = document.documentElement;
  const ticket = ++generation;
  active?.skipTransition(); active = null; root.removeAttribute('data-ui-transition');
  let applied = false;
  const apply = () => { if (!applied && ticket === generation) { applied = true; flushSync(commit); } };
  if (!document.startViewTransition || document.hidden || root.hasAttribute('data-theme-reveal') ||
    document.querySelector('.app-shell')?.dataset.input === 'keyboard' || document.querySelector('dialog[open]')) {
    apply(); return;
  }
  root.setAttribute('data-ui-transition', direction);
  let transition;
  try { transition = document.startViewTransition(apply); active = transition; }
  catch { root.removeAttribute('data-ui-transition'); apply(); return; }
  transition.ready.catch(() => {});
  transition.finished.catch(() => {}).finally(() => {
    if (active === transition) { active = null; root.removeAttribute('data-ui-transition'); }
  });
}

// Small transient surfaces keep their real DOM through exit, without delaying
// page navigation or preserving an old interactive page behind the new one.
export function Presence({ children }) {
  const show = Boolean(children);
  const [retained, setRetained] = useState(children);
  const slot = useRef(null);
  useLayoutEffect(() => { if (show) setRetained(children); }, [show, children]);
  useLayoutEffect(() => {
    const node = slot.current?.firstElementChild;
    if (!node) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const hidden = reduced ? { opacity: .7, transform: 'none' } : { opacity: 0, transform: 'translateY(6px)' };
    const visible = { opacity: 1, transform: 'none' };
    const animation = node.animate(show ? [hidden, visible] : [visible, hidden], {
      duration: reduced ? 80 : show ? 180 : 120,
      easing: 'cubic-bezier(0.23,1,0.32,1)',
      fill: 'both',
    });
    if (!show) animation.finished.then(() => setRetained(null), () => {});
    return () => animation.cancel();
  }, [show]);
  const displayed = children || retained;
  return displayed && <div ref={slot} className="motion-presence" inert={!show}>{displayed}</div>;
}
