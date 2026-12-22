// Flappy's pure simulation: no React, no DOM, so the rules can be tested. The world is a
// fixed WORLD_W × WORLD_H box, y downward, scaled by the component, so every pane width
// plays identically. Every function returns a new state; the RNG position is in the state,
// so a seed plus flaps reproduces a run.

export interface FlappyConfig {
  /** units/s² */
  gravity: number;
  /** Upward speed a flap sets, units/s (negative = up). */
  flapVelocity: number;
  /** units/s */
  maxFallSpeed: number;
  /** World speed at score 0, units/s. */
  scrollSpeed: number;
  scrollSpeedPerPipe: number;
  scrollSpeedMaxBonus: number;
  pipeWidth: number;
  /** Height of a pipe's hole. */
  pipeGap: number;
  pipeSpacing: number;
  /** Grace period: how far off the right edge the first pipe starts. */
  firstPipeOffset: number;
  /** Closest a gap edge may come to ceiling or ground. */
  gapMargin: number;
  /** Most a gap may move from the previous one. */
  gapMaxDelta: number;
  /** Collision half-size, smaller than the drawn mascot so near-misses are forgiven. */
  birdHitRadius: number;
  /** Longest time one `step` simulates, so a backgrounded tab cannot teleport through a pipe. */
  maxStepMs: number;
  /** Fixed physics tick: 30fps and 240fps machines simulate identically (fair leaderboard). */
  subStepMs: number;
}

export const WORLD_W = 100;
export const WORLD_H = 125;
export const GROUND_H = 12;
/** The world moves; the bird does not. */
export const BIRD_X = 30;
/** Drawn half-size. */
export const BIRD_DRAW_RADIUS = 6.5;

export const FLOOR_Y = WORLD_H - GROUND_H;

export const FLAPPY_DEFAULTS: FlappyConfig = {
  // A flap rises ~19 units (v² / 2g).
  gravity: 520,
  flapVelocity: -140,
  maxFallSpeed: 300,
  // ~a pipe every 1.2s.
  scrollSpeed: 52,
  // ~35% faster by pipe 30, then constant.
  scrollSpeedPerPipe: 0.6,
  scrollSpeedMaxBonus: 18,
  pipeWidth: 14,
  // The safe band (gap − collision box = 28.8) must fit one flap's 18.8 rise.
  pipeGap: 38,
  pipeSpacing: 62,
  firstPipeOffset: 30,
  gapMargin: 8,
  // ~0.9s between pipes is about two flaps of climb, so 28 is reachable.
  gapMaxDelta: 28,
  birdHitRadius: 4.6,
  maxStepMs: 50,
  subStepMs: 16,
};

export type FlappyStatus = 'ready' | 'flying' | 'dead';
export type DeathCause = 'pipe' | 'ground' | 'ceiling';

export interface Pipe {
  /** Lets the renderer tell a new pipe from a moved one. */
  id: number;
  /** Left edge. */
  x: number;
  /** Centre of the hole. */
  gapY: number;
  /** Makes a pipe worth exactly one point. */
  scored: boolean;
}

export interface FlappyState {
  status: FlappyStatus;
  birdY: number;
  /** Negative = rising. */
  birdV: number;
  pipes: Pipe[];
  score: number;
  deathCause: DeathCause | null;
  /** A dead bird has landed (the `dizzy` face). */
  grounded: boolean;
  /** Simulated, not wall-clock. */
  elapsedMs: number;
  /** World scroll distance; the ground reads it so it cannot drift from the pipes. */
  distance: number;
  /** Time not yet a whole tick. */
  carryMs: number;
  rngSeed: number;
  nextPipeId: number;
}

// Seeded (mulberry32), not Math.random: seed N always gives run N.
function nextRandom(seed: number): { value: number; seed: number } {
  const next = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(next ^ (next >>> 15), 1 | next);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, seed: next };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function nextGapY(
  seed: number,
  previousGapY: number | null,
  cfg: FlappyConfig,
): { gapY: number; seed: number } {
  const half = cfg.pipeGap / 2;
  const lo = half + cfg.gapMargin;
  const hi = FLOOR_Y - half - cfg.gapMargin;
  const r = nextRandom(seed);
  let gapY = lo + r.value * (hi - lo);
  if (previousGapY !== null) {
    gapY = clamp(gapY, previousGapY - cfg.gapMaxDelta, previousGapY + cfg.gapMaxDelta);
  }
  return { gapY: clamp(gapY, lo, hi), seed: r.seed };
}

export function createFlappyState(seed: number, cfg: FlappyConfig = FLAPPY_DEFAULTS): FlappyState {
  const base: FlappyState = {
    status: 'ready',
    // Middle of the playable band, above the ground.
    birdY: FLOOR_Y / 2,
    birdV: 0,
    pipes: [],
    score: 0,
    deathCause: null,
    grounded: false,
    elapsedMs: 0,
    distance: 0,
    carryMs: 0,
    // `| 0` so any seed is usable.
    rngSeed: seed | 0,
    nextPipeId: 1,
  };
  // Queue the first pipe up front so it is visible before the first flap.
  return spawnPipes(base, cfg);
}

export function scrollSpeedFor(score: number, cfg: FlappyConfig = FLAPPY_DEFAULTS): number {
  return cfg.scrollSpeed + Math.min(score * cfg.scrollSpeedPerPipe, cfg.scrollSpeedMaxBonus);
}

function spawnPipes(s: FlappyState, cfg: FlappyConfig): FlappyState {
  const pipes = s.pipes.slice();
  let seed = s.rngSeed;
  let nextPipeId = s.nextPipeId;
  // Keep one queued off-screen so none pops into view.
  const needUntil = WORLD_W + cfg.pipeSpacing;
  let lastX = pipes.length ? pipes[pipes.length - 1]!.x : WORLD_W + cfg.firstPipeOffset - cfg.pipeSpacing;
  let lastGapY = pipes.length ? pipes[pipes.length - 1]!.gapY : null;
  while (lastX < needUntil) {
    const x = lastX + cfg.pipeSpacing;
    const g = nextGapY(seed, lastGapY, cfg);
    seed = g.seed;
    pipes.push({ id: nextPipeId++, x, gapY: g.gapY, scored: false });
    lastX = x;
    lastGapY = g.gapY;
  }
  if (pipes.length === s.pipes.length) return s;
  return { ...s, pipes, rngSeed: seed, nextPipeId };
}

export function flap(s: FlappyState, cfg: FlappyConfig = FLAPPY_DEFAULTS): FlappyState {
  if (s.status === 'dead') return s;
  return { ...s, status: 'flying', birdV: cfg.flapVelocity };
}

/** Advance by real time: clamp to `maxStepMs`, then whole `subStepMs` ticks. */
export function step(s: FlappyState, dtMs: number, cfg: FlappyConfig = FLAPPY_DEFAULTS): FlappyState {
  // Nothing moves until the first flap.
  if (s.status === 'ready') return s;
  const total = clamp(dtMs, 0, cfg.maxStepMs);
  if (total <= 0) return s;
  // Leftover time is carried, never dropped.
  let bank = s.carryMs + total;
  const tick = cfg.subStepMs / 1000;
  let next = s;
  while (bank >= cfg.subStepMs) {
    next = advance(next, tick, cfg);
    bank -= cfg.subStepMs;
  }
  return { ...next, carryMs: bank, elapsedMs: s.elapsedMs + total };
}

/** `dt` in seconds. */
function advance(s: FlappyState, dt: number, cfg: FlappyConfig): FlappyState {
  // Gravity applies after death too, so a clipped bird falls.
  const birdV = Math.min(s.birdV + cfg.gravity * dt, cfg.maxFallSpeed);
  let birdY = s.birdY + birdV * dt;

  if (s.status === 'dead') {
    // Post-mortem: fall, land, stop.
    const rest = FLOOR_Y - cfg.birdHitRadius;
    if (birdY >= rest) return { ...s, birdY: rest, birdV: 0, grounded: true };
    return { ...s, birdY, birdV };
  }

  const speed = scrollSpeedFor(s.score, cfg);
  let score = s.score;

  const moved: Pipe[] = [];
  for (const p of s.pipes) {
    const x = p.x - speed * dt;
    let scored = p.scored;
    if (!scored && BIRD_X > x + cfg.pipeWidth) {
      scored = true;
      score += 1;
    }
    if (x + cfg.pipeWidth < -cfg.pipeWidth) continue;
    moved.push(x === p.x && scored === p.scored ? p : { ...p, x, scored });
  }

  // Ceiling and ground both end the run.
  let deathCause: DeathCause | null = null;
  if (birdY - cfg.birdHitRadius <= 0) {
    birdY = cfg.birdHitRadius;
    deathCause = 'ceiling';
  } else if (birdY + cfg.birdHitRadius >= FLOOR_Y) {
    birdY = FLOOR_Y - cfg.birdHitRadius;
    deathCause = 'ground';
  } else if (hitsAnyPipe(birdY, moved, cfg)) {
    deathCause = 'pipe';
  }

  const flying: FlappyState = {
    ...s,
    birdY,
    birdV,
    pipes: moved,
    distance: s.distance + speed * dt,
    score,
    status: deathCause ? 'dead' : 'flying',
    deathCause,
    grounded: deathCause === 'ground',
  };
  return deathCause ? flying : spawnPipes(flying, cfg);
}

export function hitsAnyPipe(birdY: number, pipes: Pipe[], cfg: FlappyConfig = FLAPPY_DEFAULTS): boolean {
  const r = cfg.birdHitRadius;
  const half = cfg.pipeGap / 2;
  for (const p of pipes) {
    const overlapsHorizontally = BIRD_X + r > p.x && BIRD_X - r < p.x + cfg.pipeWidth;
    if (!overlapsHorizontally) continue;
    if (birdY - r < p.gapY - half || birdY + r > p.gapY + half) return true;
  }
  return false;
}

export function nextPipe(s: FlappyState, cfg: FlappyConfig = FLAPPY_DEFAULTS): Pipe | null {
  for (const p of s.pipes) if (p.x + cfg.pipeWidth >= BIRD_X) return p;
  return null;
}
