import React, { useLayoutEffect, useRef } from 'react';
import backdrop from './assets/widget-demo.webp';
import { stepSpring } from './vendor/liquid-glass/engine';
import { createWidgetPreviewOptics } from './widget-preview-optics.mjs';
import './widget-preview-material.css';

const hoverSpring = { omega: 18, zeta: .7 };
const hoverReach = 104;

export function WidgetPreviewMaterial({ panel, radius, bezelWidth, distortion, scale, theme, interactive = true }) {
  const canvas = useRef(null), redraw = useRef(null), options = useRef(null);
  useLayoutEffect(() => {
    options.current = { radius, bezelWidth, distortion, scale, theme, interactive };
    redraw.current?.();
  }, [radius, bezelWidth, distortion, scale, theme, interactive]);
  useLayoutEffect(() => {
    const node = canvas.current, image = new Image();
    const stage = node.parentElement;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const presence = { x: 0, v: 0 };
    const light = { x: 0, y: 0, strength: 0 };
    let renderer, frame, pointer, previousTime = 0;
    const draw = () => {
      if (!renderer || frame !== undefined) return;
      frame = requestAnimationFrame(time => {
        frame = undefined;
        const lens = panel.current;
        if (!lens) return;
        let moving = false;
        if (reducedMotion.matches || !options.current.interactive) {
          presence.x = presence.v = light.strength = 0;
        } else {
          const elapsed = previousTime ? Math.min(.05, (time - previousTime) / 1000) : 1 / 60;
          let proximity = 0;
          if (pointer) {
            const rect = lens.getBoundingClientRect();
            const dx = Math.max(rect.left - pointer.x, pointer.x - rect.right, 0);
            const dy = Math.max(rect.top - pointer.y, pointer.y - rect.bottom, 0);
            const near = Math.max(0, 1 - Math.hypot(dx, dy) / (hoverReach * options.current.scale));
            proximity = near * near * (3 - 2 * near);
            const blend = presence.x > 0 ? 1 - Math.exp(-elapsed / .025) : 1;
            light.x += (pointer.x - light.x) * blend;
            light.y += (pointer.y - light.y) * blend;
            moving = proximity > 0 && Math.hypot(pointer.x - light.x, pointer.y - light.y) > .1;
          }
          moving = stepSpring(presence, proximity, hoverSpring, elapsed) || moving;
          light.strength = Math.max(0, Math.min(1, presence.x));
        }
        renderer.draw(lens, options.current, light);
        previousTime = moving ? time : 0;
        if (moving) draw();
      });
    };
    const trackPointer = event => {
      if (event.pointerType === 'touch') return;
      pointer = { x: event.clientX, y: event.clientY };
      if (options.current.interactive && !reducedMotion.matches) draw();
    };
    const clearPointer = () => { pointer = undefined; draw(); };
    redraw.current = draw;
    const observer = new ResizeObserver(draw);
    observer.observe(stage);
    if (panel.current) observer.observe(panel.current);
    stage.addEventListener('pointermove', trackPointer, { passive: true });
    stage.addEventListener('pointerleave', clearPointer);
    stage.addEventListener('pointercancel', clearPointer);
    reducedMotion.addEventListener('change', draw);
    image.onload = () => { renderer = createWidgetPreviewOptics(node, image); draw(); };
    image.src = backdrop;
    return () => {
      redraw.current = null;
      image.onload = null;
      stage.removeEventListener('pointermove', trackPointer);
      stage.removeEventListener('pointerleave', clearPointer);
      stage.removeEventListener('pointercancel', clearPointer);
      reducedMotion.removeEventListener('change', draw);
      observer.disconnect();
      cancelAnimationFrame(frame);
      renderer?.dispose();
    };
  }, [panel]);
  return <canvas className="widget-demo-material" aria-hidden="true" ref={canvas} />;
}
