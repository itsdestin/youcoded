/**
 * Pose and physics data for rigged mascots. Poses are DATA on named rig parts, so new poses
 * ship with the app and apply to every existing rig.
 */
import type { BodyLoop } from './rig-body-loop';

export const LIMB_IDS = ['rig-arm-left', 'rig-arm-right', 'rig-leg-left', 'rig-leg-right'] as const;
export type LimbId = (typeof LIMB_IDS)[number];
// The tail springs like a limb but has no pose entries, so it is not in LIMB_IDS.
export type RigPartId = LimbId | 'rig-tail' | 'rig-body';
export type FaceName = 'idle' | 'welcome' | 'curious' | 'shocked' | 'dizzy' | 'happy' | 'shutdown';

/**
 * Fallbacks for a face a rig has not drawn (older community rigs lack `happy`/`shutdown`):
 * without one the buddy has no face. Nearest first, ending at `welcome`.
 */
export const FACE_FALLBACK: Record<FaceName | 'blink', ReadonlyArray<FaceName | 'blink'>> = {
  idle: ['welcome'],
  welcome: ['idle'],
  curious: ['welcome', 'idle'],
  shocked: ['welcome', 'idle'],
  dizzy: ['shocked', 'welcome', 'idle'],
  blink: ['welcome', 'idle'],
  happy: ['welcome', 'idle'],
  // `blink` is closed eyes.
  shutdown: ['blink', 'idle', 'welcome'],
};
export type PoseName =
  | 'idle' | 'pressed' | 'welcome' | 'curious' | 'shocked' | 'dizzy' | 'flap'
  | 'peek' | 'peek-right' | 'peek-left' | 'sleep';

/**
 * `scale` and `rig-body`: falling asleep settles the body, which eases by transition and is
 * deliberately not spring-driven (an overshoot reads as a flinch).
 */
export interface PartPose { rotate?: number; tx?: number; ty?: number; scale?: number; hidden?: boolean; }
export interface PoseDef {
  parts: Partial<Record<RigPartId, PartPose>>;
  /** `blink` lets a pose hold the eyes shut. */
  face: FaceName | 'blink';
  wave?: boolean;
}

// Limbs hang from their pivot (rig contract). Positive = clockwise, so raising the RIGHT arm
// outward is NEGATIVE, the left POSITIVE.
export const POSES: Record<PoseName, PoseDef> = {
  // Idle posture with the open-eyed welcome face; the rig's 'idle' face is for pressed.
  idle:    { parts: { 'rig-arm-left': { ty: 0.5 }, 'rig-arm-right': { ty: 0.5 } }, face: 'welcome' },
  // Same arm drop as idle so grabbing does not pop the shoulders.
  pressed: { parts: { 'rig-arm-left': { ty: 0.5 }, 'rig-arm-right': { ty: 0.5 } }, face: 'idle' },
  welcome: { parts: { 'rig-arm-right': { rotate: -160 } }, face: 'welcome', wave: true },
  curious: { parts: {}, face: 'curious' },
  shocked: { parts: { 'rig-arm-left': { rotate: 130 }, 'rig-arm-right': { rotate: -130 } }, face: 'shocked' },
  dizzy:   { parts: { 'rig-arm-left': { rotate: -14 }, 'rig-arm-right': { rotate: 14 } }, face: 'dizzy' },
  // Flappy's wing-beat, higher than 'shocked'. Flipping to it and back to 'idle' beats via the
  // springs, for every theme's rig.
  flap:    { parts: { 'rig-arm-left': { rotate: 150 }, 'rig-arm-right': { rotate: -150 } }, face: 'welcome' },
  // Arms curled inward grip the screen edge while the body sinks past it.
  peek:    { parts: { 'rig-arm-left': { rotate: -160 }, 'rig-arm-right': { rotate: 160 } }, face: 'welcome' },
  // Side peek hides the rig's own arms: the edge mittens are the hands, else a third arm shows.
  'peek-right': { parts: { 'rig-arm-left': { hidden: true }, 'rig-arm-right': { hidden: true }, 'rig-leg-left': { rotate: -10 } }, face: 'curious' },
  'peek-left':  { parts: { 'rig-arm-left': { hidden: true }, 'rig-arm-right': { hidden: true }, 'rig-leg-right': { rotate: 10 } }, face: 'curious' },

  // Asleep: body squats, arm nubs pulled in by TRANSLATION (a large rotation reads as ears).
  // The pose's own face holds the eyes shut.
  sleep: {
    parts: {
      'rig-body': { ty: 2.2, scale: 0.94 },
      'rig-arm-left': { ty: 5, tx: 1.7 },
      'rig-arm-right': { ty: 5, tx: -1.7 },
      'rig-leg-left': { hidden: true },
      'rig-leg-right': { hidden: true },
    },
    face: 'shutdown',
  },
};

export function parsePivot(attr: string | null): { x: number; y: number } | null {
  if (!attr) return null;
  const parts = attr.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 2 || parts.some(Number.isNaN)) return null;
  return { x: parts[0], y: parts[1] };
}

/** Pivot when a part declares no data-pivot: top centre, since limbs hang. */
export function defaultPivot(
  partId: RigPartId,
  bbox: { x: number; y: number; width: number; height: number },
): { x: number; y: number } {
  void partId; // reserved
  return { x: bbox.x + bbox.width / 2, y: bbox.y };
}

export interface SpringState { value: number; velocity: number; }

// Underdamped on purpose (the soft-toy wobble); dt clamped so a resumed rAF cannot explode.
export function stepSpring(s: SpringState, target: number, dtMs: number, stiffness = 170, damping = 16): SpringState {
  const dt = Math.min(dtMs, 64) / 1000;
  const accel = stiffness * (target - s.value) - damping * s.velocity;
  const velocity = s.velocity + accel * dt;
  return { value: s.value + velocity * dt, velocity };
}

export function isSettled(s: SpringState, target: number): boolean {
  return Math.abs(s.value - target) < 0.15 && Math.abs(s.velocity) < 0.15;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// Motion styles: a body loop, limb sway through the same springs, and a blink cadence.
// Callers default to 'chill'.
export type MotionStyle = 'chill' | 'bouncy' | 'floaty' | 'hyper' | 'sleepy';

/** [min gap ms, random range ms, closed ms] */
export const BLINK_CFG: Record<MotionStyle, [number, number, number]> = {
  chill: [6000, 6000, 120],
  bouncy: [5000, 4000, 100],
  floaty: [7000, 7000, 160],
  hyper: [2200, 2800, 80],
  sleepy: [3000, 3000, 430],
};

export const IDLE_BODY_LOOP: Record<MotionStyle, { loop: BodyLoop; ms?: number }> = {
  chill: { loop: 'breathe' },
  bouncy: { loop: 'bounce' },
  floaty: { loop: 'float' },
  hyper: { loop: 'breathe', ms: 1800 },
  sleepy: { loop: 'sleep' },
};

export type SwayTargets = Partial<Record<LimbId | 'rig-tail', number>>;
const SWAY_ZERO: SwayTargets = {};

/** Degrees added to the pose base. */
export function idleSway(t: number, style: MotionStyle, intensity: number): SwayTargets {
  const I = intensity;
  if (style === 'bouncy') {
    const a = Math.sin(t / 165) * 2.4 * I;
    return { 'rig-arm-left': -a, 'rig-arm-right': a, 'rig-leg-left': a * 0.5, 'rig-leg-right': -a * 0.5, 'rig-tail': a * 2.2 };
  }
  if (style === 'floaty') {
    const a = Math.sin(t / 1250) * 7 * I;
    const b = Math.sin(t / 1250 + 2.1) * 4 * I;
    return { 'rig-arm-left': -8 * I + a, 'rig-arm-right': 8 * I - a, 'rig-leg-left': b, 'rig-leg-right': -b, 'rig-tail': a };
  }
  if (style === 'sleepy') {
    const a = Math.sin(t / 1700) * 1.6 * I;
    return { 'rig-arm-left': -7 * I + a, 'rig-arm-right': 7 * I - a, 'rig-tail': a };
  }
  if (style === 'hyper') {
    const a = Math.sin(t / 300) * 1.2 * I;
    return { 'rig-arm-left': a, 'rig-arm-right': -a, 'rig-tail': Math.sin(t / 220) * 5 * I };
  }
  return SWAY_ZERO;
}

/** Welcome wave on the arm's spring: published rigs have no wave wrapper. */
export function waveSway(t: number): number {
  return Math.sin((t / 700) * Math.PI * 2) * 8;
}

/**
 * Limb targets from drag velocity (normalized to the 80px window by the caller). Limbs trail
 * BEHIND: dragging right is positive.
 */
export function dragTargets(vx: number, vy: number): Record<LimbId, number> {
  const lean = clamp(vx * 2.2, -40, 40);
  const lift = clamp(vy * 0.8, -10, 10);
  return {
    'rig-arm-left': clamp(lean * 1.4 + lift, -65, 65),
    'rig-arm-right': clamp(lean * 1.4 - lift, -65, 65),
    'rig-leg-left': clamp(lean * 1.1, -55, 55),
    'rig-leg-right': clamp(lean * 1.1, -55, 55),
  };
}
