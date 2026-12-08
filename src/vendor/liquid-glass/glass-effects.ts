type GlassEffects = 'full' | 'soft' | 'fast'

const strengths: Record<GlassEffects, number> = { full: 1, soft: 0.42, fast: 0 }
let mode: GlassEffects = 'full'
const listeners = new Set<() => void>()

export const glassIsFast = () => mode === 'fast'
export const glassEffectsStrength = () => strengths[mode]

export function subscribeGlassEffects(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setGlassEffects(value: unknown) {
  const next = value === 'soft' || value === 'fast' ? value : 'full'
  if (mode === next) return
  mode = next
  document.documentElement.dataset.glassEffects = mode
  for (const listener of listeners) listener()
}
