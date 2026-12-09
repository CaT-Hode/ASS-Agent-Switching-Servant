type GlassEffects = 'full' | 'soft' | 'fast'
type GlassDetail = 'auto' | 'gentle' | 'off'
type GlassOptions = {
  pointerLight?: GlassDetail
  buttonMotion?: GlassDetail
  notificationRipple?: boolean
}

const strengths: Record<GlassEffects, number> = { full: 1, soft: 0.42, fast: 0 }
const detailStrengths: Record<GlassDetail, number> = { auto: 1, gentle: 0.45, off: 0 }
let mode: GlassEffects = 'full'
let pointer = 1
let motion = 1
let ripple = true
const listeners = new Set<() => void>()

export const glassIsFast = () => mode === 'fast'
export const glassEffectsStrength = () => strengths[mode]
export const glassPointerLightStrength = () => strengths[mode] * pointer
export const glassButtonMotionStrength = () => strengths[mode] * motion
export const glassNotificationRipple = () => ripple

export function subscribeGlassEffects(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setGlassEffects(value: unknown, options?: GlassOptions) {
  const next = value === 'soft' || value === 'fast' ? value : 'full'
  const nextPointer = detailStrengths[options?.pointerLight ?? 'auto'] ?? 1
  const nextMotion = detailStrengths[options?.buttonMotion ?? 'auto'] ?? 1
  const nextRipple = options?.notificationRipple !== false
  if (mode === next && pointer === nextPointer && motion === nextMotion && ripple === nextRipple) return
  mode = next
  pointer = nextPointer
  motion = nextMotion
  ripple = nextRipple
  document.documentElement.dataset.glassEffects = mode
  for (const listener of listeners) listener()
}
