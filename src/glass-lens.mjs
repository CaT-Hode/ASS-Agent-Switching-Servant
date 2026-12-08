export function positionGlassLens(group) {
  const selected = group.querySelector('[aria-current="page"], [aria-pressed="true"]');
  group.toggleAttribute('data-glass-selected', Boolean(selected));
  if (!selected) return;
  group.style.setProperty('--ass-lens-x', `${selected.offsetLeft}px`);
  group.style.setProperty('--ass-lens-y', `${selected.offsetTop}px`);
  group.style.setProperty('--ass-lens-width', `${selected.offsetWidth}px`);
  group.style.setProperty('--ass-lens-height', `${selected.offsetHeight}px`);
}

export function observeGlassLens(group) {
  const observer = new ResizeObserver(() => positionGlassLens(group));
  observer.observe(group);
  return () => observer.disconnect();
}
