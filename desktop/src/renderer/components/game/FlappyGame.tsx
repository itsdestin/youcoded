// Flappy: pixels, keys and the mascot (the bird is the theme's rig). Rules are in
// flappy-engine.ts. Nothing here watches the assistant: no pause when a turn ends.
// One rAF loop writes transforms straight to DOM nodes; React state changes only for score,
// death and pose.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTheme } from '../../state/theme-context';
import { isTypingTarget } from '../../utils/is-typing-target';
import { getCapabilities } from '../../platform';
import { MascotRig, type RigMotion } from '../mascot/MascotRig';
import { sanitizeRigSvg } from '../mascot/sanitize-rig-svg';
import { defaultMascotPaint } from '../mascot/default-mascot-paint';
import type { PoseName } from '../mascot/mascot-poses';
import { Button } from '../ui';
import { prefersTouchInput } from '../../utils/touch-input';
import type { SoloGameProps } from './game-registry';
import {
  createFlappyState, flap, step,
  FLAPPY_DEFAULTS, WORLD_W, WORLD_H, GROUND_H, BIRD_X, BIRD_DRAW_RADIUS,
  type FlappyState, type DeathCause,
} from './flappy-engine';
import RunOverCard from './RunOverCard';

const CFG = FLAPPY_DEFAULTS;
/** Fixed: the engine's world is fixed; the box is letterboxed into the pane. */
const ASPECT = WORLD_W / WORLD_H;

/** Pipe columns are pooled, so a new pipe costs a transform, not a render. */
const PIPE_SLOTS = 6;

/** The rig has no whole-body rotation, so pitch goes on the element hosting it. */
const PITCH_GAIN = 0.16;
const PITCH_UP = -25;
const PITCH_DOWN = 60;

/** How long the `flap` pose is held, ms: enough for the arm springs to reach it. */
const FLAP_POSE_MS = 150;

const GROUND_STRIPE = 9;

/*
 * Colours are theme surfaces mixed toward the accent: plain surface tokens are nearly the
 * sky's colour in the dark theme, so pipes would be invisible.
 */
const PIPE_FILL = 'color-mix(in srgb, var(--accent) 20%, var(--inset))';
const PIPE_CAP_FILL = 'color-mix(in srgb, var(--accent) 32%, var(--inset))';
const GROUND_FILL = 'color-mix(in srgb, var(--accent) 26%, var(--inset))';
const GROUND_STRIPE_FILL = 'color-mix(in srgb, var(--accent) 40%, var(--inset))';
/*
 * The sky is ALWAYS painted (the games pane is opaque, so a theme wallpaper cannot show
 * through). A landscape with parallax hills, all in theme-accent mixes.
 */
const SKY_TOP = 'color-mix(in srgb, var(--accent) 3%, var(--well))';
const SKY_HORIZON = 'color-mix(in srgb, var(--accent) 14%, var(--well))';
const SKY_GRADIENT = `linear-gradient(to bottom, ${SKY_TOP} 0%, ${SKY_HORIZON} 100%)`;

/** Far to near: darker and faster. Different `tile` widths keep the bands out of step. */
const HILLS = [
  { fill: 'color-mix(in srgb, var(--accent) 10%, var(--well))', tile: 340, top: 46, amp: 13, speed: 0.10 },
  { fill: 'color-mix(in srgb, var(--accent) 17%, var(--well))', tile: 250, top: 58, amp: 11, speed: 0.20 },
  { fill: 'color-mix(in srgb, var(--accent) 25%, var(--well))', tile: 190, top: 70, amp: 8,  speed: 0.34 },
] as const;

const SUN_FILL = 'color-mix(in srgb, var(--accent) 13%, transparent)';
const CLOUD_FILL = 'color-mix(in srgb, var(--accent) 7%, transparent)';
const CLOUD_FILL_SOFT = 'color-mix(in srgb, var(--accent) 5%, transparent)';
/** Three uneven puffs: one centred blob tiles visibly. */
const CLOUD_TILE_PX = 260;
const CLOUD_IMAGE = [
  `radial-gradient(34px 13px at 40px 20%, ${CLOUD_FILL} 0 60%, transparent 62%)`,
  `radial-gradient(22px 9px at 66px 17%, ${CLOUD_FILL} 0 60%, transparent 62%)`,
  `radial-gradient(44px 16px at 176px 34%, ${CLOUD_FILL_SOFT} 0 60%, transparent 62%)`,
  `radial-gradient(28px 11px at 206px 30%, ${CLOUD_FILL_SOFT} 0 60%, transparent 62%)`,
].join(', ');

function deathReason(cause: DeathCause | null): string {
  if (cause === 'ground') return 'You hit the ground';
  if (cause === 'ceiling') return 'You hit the ceiling';
  return 'You hit a pipe';
}

/**
 * A path, not a gradient, to get a horizon. `Q` then `T`s alternates crest and trough and
 * ends each half-tile at the same height, so it wraps seamlessly; drawn one tile wider than
 * the field.
 */
function HillBand({
  bandRef, fill, tile, top, amp, width,
}: {
  bandRef: React.RefObject<HTMLDivElement | null>;
  fill: string; tile: number; top: number; amp: number; width: number;
}) {
  const total = width + tile;
  const half = tile / 2;
  let d = `M 0 ${amp} Q ${tile / 4} 0, ${half} ${amp}`;
  for (let x = tile; x <= total + half; x += half) d += ` T ${x} ${amp}`;
  d += ` L ${total + half} 100 L 0 100 Z`;
  return (
    <div
      ref={bandRef}
      aria-hidden="true"
      className="absolute left-0 pointer-events-none"
      style={{ top: `${top}%`, bottom: 0, width: total + half }}
    >
      <svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${total + half} 100`}
        preserveAspectRatio="none"
      >
        <path d={d} fill={fill} />
      </svg>
    </div>
  );
}

/** The bird is never dragged: limbs follow the pose only. */
const STATIC_MOTION: { current: RigMotion } = { current: { vx: 0, vy: 0, dragging: false } };

/**
 * A theme rig need only have a body; without both arms fall back to the default buddy (null
 * URL) so it can flap. Starts on the default, so no wingless first frame.
 */
function useWingedRig(): string | null {
  const { activeTheme } = useTheme();
  // Rigs load over theme-asset://, which only Electron has.
  const themeRig = getCapabilities().themeRigs ? activeTheme?.mascot?.rig ?? null : null;
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!themeRig) { setUrl(null); return; }
    let alive = true;
    // A second read of the browser-cached file, to check for wings without changing MascotRig.
    fetch(themeRig)
      .then((r) => r.text())
      .then((text) => { if (alive) setUrl(hasWings(text) ? themeRig : null); })
      .catch(() => { if (alive) setUrl(null); });
    return () => { alive = false; };
  }, [themeRig]);

  return url;
}

/** Sanitized before inspection, and never put in the document. */
function hasWings(svgText: string): boolean {
  const clean = sanitizeRigSvg(svgText);
  if (!clean) return false;
  // XMLSerializer always emits double quotes, so this is exact.
  return clean.includes('id="rig-arm-left"') && clean.includes('id="rig-arm-right"');
}

export default function FlappyGame({ onEnd, best, onExit, onlineBestUnknown }: SoloGameProps) {
  const { theme, activeTheme, reducedEffects } = useTheme();
  const rigUrl = useWingedRig();

  // A ref: it changes every frame and needs no re-render.
  const sim = useRef<FlappyState>(createFlappyState(newSeed()));

  const [phase, setPhase] = useState<FlappyState['status']>('ready');
  const [score, setScore] = useState(0);
  const [pose, setPose] = useState<PoseName>('idle');
  const [focused, setFocused] = useState(false);

  // Written by the loop.
  const areaRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const birdRef = useRef<HTMLDivElement>(null);
  const groundRef = useRef<HTMLDivElement>(null);
  const cloudRef = useRef<HTMLDivElement>(null);
  // HILLS is constant, so these are not conditional hooks.
  const hillRefs = [
    useRef<HTMLDivElement>(null),
    useRef<HTMLDivElement>(null),
    useRef<HTMLDivElement>(null),
  ];
  const pipeRefs = useRef<(HTMLDivElement | null)[]>([]);

  // State for the markup and a ref for the loop, so resizing does not rebuild the loop.
  const [box, setBox] = useState({ w: 0, h: 0 });
  const scaleRef = useRef(0);
  const flapUntil = useRef(0);
  const reported = useRef(false);
  // In a ref so changing it never restarts the loop.
  const reducedRef = useRef(reducedEffects);
  reducedRef.current = reducedEffects;
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  // Letterboxed, never stretched: a wider pane must not give more warning before each pipe.
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const h = Math.max(0, Math.min(r.height, r.width / ASPECT));
      const w = h * ASPECT;
      scaleRef.current = h / WORLD_H;
      setBox((prev) => (Math.abs(prev.h - h) < 0.5 && Math.abs(prev.w - w) < 0.5 ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Empty deps on purpose: the loop reads refs, and rebuilding it would drop frames.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = now - last;
      last = now;
      // The engine clamps dt (`maxStepMs`), or a hidden pane returns and passes through a pipe.
      const next = step(sim.current, dt, CFG);
      sim.current = next;
      paint(next);
      syncUi(next, now);
    };

    const paint = (s: FlappyState) => {
      const scale = scaleRef.current;
      if (!scale) return;
      const reduced = reducedRef.current;

      const bird = birdRef.current;
      if (bird) {
        const size = BIRD_DRAW_RADIUS * 2 * scale;
        const x = BIRD_X * scale - size / 2;
        const y = s.birdY * scale - size / 2;
        // Reduced effects: no tilting.
        const pitch = reduced ? 0 : clamp(s.birdV * PITCH_GAIN, PITCH_UP, PITCH_DOWN);
        bird.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) rotate(${pitch.toFixed(1)}deg)`;
      }

      // Transform-only, so no frame triggers layout.
      const gapHalf = (CFG.pipeGap / 2) * scale;
      // A full playfield tall, so the upper half can always clear the top.
      const colH = WORLD_H * scale;
      for (let i = 0; i < PIPE_SLOTS; i++) {
        const slot = pipeRefs.current[i];
        if (!slot) continue;
        const p = s.pipes[i];
        if (!p) { slot.style.visibility = 'hidden'; continue; }
        slot.style.visibility = 'visible';
        const x = p.x * scale;
        const gapY = p.gapY * scale;
        const top = slot.firstElementChild as HTMLElement | null;
        const bottom = slot.lastElementChild as HTMLElement | null;
        if (top) top.style.transform = `translate(${x.toFixed(1)}px, ${(gapY - gapHalf - colH).toFixed(1)}px)`;
        if (bottom) bottom.style.transform = `translate(${x.toFixed(1)}px, ${(gapY + gapHalf).toFixed(1)}px)`;
      }

      // Reduced motion stops the decorative scroll; the pipes are the game and keep coming.
      const stripe = GROUND_STRIPE * scale;
      if (groundRef.current) {
        const off = reduced ? 0 : -((s.distance * scale) % stripe);
        groundRef.current.style.transform = `translateX(${off.toFixed(1)}px)`;
      }
      // Each layer wraps on its own tile width.
      if (cloudRef.current) {
        const off = reduced ? 0 : -((s.distance * scale * 0.06) % CLOUD_TILE_PX);
        cloudRef.current.style.transform = `translateX(${off.toFixed(1)}px)`;
      }
      for (let i = 0; i < HILLS.length; i++) {
        const el = hillRefs[i]?.current;
        if (!el) continue;
        const h = HILLS[i]!;
        const off = reduced ? 0 : -((s.distance * scale * h.speed) % h.tile);
        el.style.transform = `translateX(${off.toFixed(1)}px)`;
      }
    };

    const syncUi = (s: FlappyState, now: number) => {
      setPhase((p) => (p === s.status ? p : s.status));
      setScore((v) => (v === s.score ? v : s.score));
      const want: PoseName =
        s.status === 'dead'
          ? (s.grounded ? 'dizzy' : 'shocked')
          : s.status === 'flying' && now < flapUntil.current
            ? 'flap'
            : 'idle';
      setPose((p) => (p === want ? p : want));
      if (s.status === 'dead' && !reported.current) {
        reported.current = true;
        // Starts the window in which a key-retry is ignored.
        diedAt.current = now;
        // Exactly once per run.
        onEndRef.current(s.score);
      }
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const doFlap = useCallback(() => {
    if (sim.current.status === 'dead') return;
    sim.current = flap(sim.current, CFG);
    flapUntil.current = performance.now() + FLAP_POSE_MS;
  }, []);

  // A key-retry is ignored briefly after death, so the flap already in the air cannot skip
  // the score. Clicking has no guard.
  const diedAt = useRef(0);
  const RETRY_LOCKOUT_MS = 450;

  const restart = useCallback(() => {
    reported.current = false;
    diedAt.current = 0;
    flapUntil.current = 0;
    sim.current = createFlappyState(newSeed());
    setScore(0);
    setPhase('ready');
    setPose('idle');
    fieldRef.current?.focus({ preventScroll: true });
  }, []);

  // Bound to the playfield, never `window`, so typing in chat cannot flap. Held-key state is
  // ours: Electron on Linux does not reliably set `e.repeat`.
  const flapKeyHeld = useRef(false);
  const isFlapKey = (e: React.KeyboardEvent<HTMLDivElement>) =>
    e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter';
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (!isFlapKey(e)) return;
    // One press is one flap.
    if (flapKeyHeld.current) { e.preventDefault(); return; }
    flapKeyHeld.current = true;
    // Space would otherwise scroll the pane.
    e.preventDefault();
    if (sim.current.status === 'dead') {
      if (performance.now() - diedAt.current >= RETRY_LOCKOUT_MS) restart();
      return;
    }
    doFlap();
  }, [doFlap, restart]);
  const onKeyUp = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isFlapKey(e)) flapKeyHeld.current = false;
  }, []);

  // Focus on open unless the person is typing (no focus trap).
  useEffect(() => {
    if (!isTypingTarget(document.activeElement)) fieldRef.current?.focus({ preventScroll: true });
  }, []);

  const scale = box.h / WORLD_H;
  const groundPx = GROUND_H * scale;
  const birdPx = BIRD_DRAW_RADIUS * 2 * scale;
  const pipePx = CFG.pipeWidth * scale;

  return (
    <div className="p-3 flex-1 min-h-0 flex flex-col gap-3">
      <div className="flex items-end gap-4">
        <Stat label="Pipes" value={String(score)} />
        <Stat label="Best" value={best != null ? String(best) : '—'} />
        <div className="flex-1" />
        <Button variant="secondary" size="sm" onClick={restart}>New run</Button>
      </div>

      <div ref={areaRef} className="flex-1 min-h-0 flex items-center justify-center">
        <div
          ref={fieldRef}
          tabIndex={0}
          role="application"
          aria-label="Flappy. Press Space or Enter to flap."
          // While focused, window-level key handlers leave Space to the game.
          data-game-keys="space"
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); flapKeyHeld.current = false; }}
          onPointerDown={(e) => {
            e.preventDefault(); // keeps the click from stealing focus back
            fieldRef.current?.focus({ preventScroll: true });
            if (sim.current.status === 'dead') return;
            doFlap();
          }}
          style={{ width: box.w || undefined, height: box.h || undefined }}
          className={[
            'relative overflow-hidden rounded-lg border outline-none select-none touch-none',
            'bg-well',
            // A ring on click focus too (not focus-visible): focus decides whether Space flaps or scrolls.
            focused ? 'border-accent ring-2 ring-accent/40' : 'border-edge',
          ].join(' ')}
        >
          {/* Sky. */}
          <div
            aria-hidden="true"
            className="absolute inset-0 pointer-events-none"
            style={{ backgroundImage: SKY_GRADIENT }}
          />

          <div
            aria-hidden="true"
            className="absolute rounded-full pointer-events-none"
            style={{
              right: '14%', top: '10%',
              width: Math.max(26, box.w * 0.13), height: Math.max(26, box.w * 0.13),
              background: `radial-gradient(circle, ${SUN_FILL} 0 58%, transparent 70%)`,
            }}
          />

          <div
            ref={cloudRef}
            aria-hidden="true"
            className="absolute inset-y-0 left-0 pointer-events-none"
            style={{
              width: `calc(100% + ${CLOUD_TILE_PX}px)`,
              backgroundImage: CLOUD_IMAGE,
              backgroundSize: `${CLOUD_TILE_PX}px 100%`,
              backgroundRepeat: 'repeat-x',
            }}
          />
          {HILLS.map((h, i) => (
            <HillBand
              key={h.top}
              bandRef={hillRefs[i]!}
              fill={h.fill}
              tile={h.tile}
              top={h.top}
              amp={h.amp}
              width={box.w}
            />
          ))}

          {Array.from({ length: PIPE_SLOTS }, (_, i) => (
            <div
              key={i}
              ref={(el) => { pipeRefs.current[i] = el; }}
              aria-hidden="true"
              className="absolute inset-0 pointer-events-none"
              style={{ visibility: 'hidden' }}
            >
              <PipeColumn width={pipePx} height={box.h} cap="bottom" />
              <PipeColumn width={pipePx} height={box.h} cap="top" />
            </div>
          ))}

          {/* The pitch and the rig's tint variables live on this host element. */}
          <div
            ref={birdRef}
            aria-hidden="true"
            className="absolute top-0 left-0 pointer-events-none"
            style={{
              width: birdPx || 0,
              height: birdPx || 0,
              willChange: 'transform',
              ['--rig-accent' as string]: 'var(--accent)',
              ['--rig-on-accent' as string]: 'var(--on-accent)',
              ['--rig-line' as string]: 'var(--fg)',
              ...defaultMascotPaint(theme, true),
            }}
          >
            <MascotRig
              svgUrl={rigUrl}
              pose={pose}
              motionRef={STATIC_MOTION}
              reducedEffects={reducedEffects}
            />
          </div>

          {/* Driven by the engine's `distance`, so the ground cannot slide under the pipes. */}
          <div
            aria-hidden="true"
            className="absolute inset-x-0 bottom-0 overflow-hidden border-t border-edge"
            style={{ height: groundPx || 0, background: GROUND_FILL }}
          >
            <div
              ref={groundRef}
              className="absolute inset-y-0 left-0"
              style={{
                width: `calc(100% + ${GROUND_STRIPE * scale}px)`,
                backgroundImage: `repeating-linear-gradient(90deg, transparent 0 ${(GROUND_STRIPE * scale) / 2}px, ${GROUND_STRIPE_FILL} ${(GROUND_STRIPE * scale) / 2}px ${GROUND_STRIPE * scale}px)`,
              }}
            />
          </div>

          {/* pointer-events-none: the whole field stays one flap target. */}
          {phase === 'ready' && (
            // Below the middle: centred, it prints across the bird.
            <div className="absolute inset-x-0 bottom-[22%] flex flex-col items-center gap-1 pointer-events-none">
              <span className="text-sm font-semibold text-fg">Press Space to fly</span>
              <span className="text-2xs text-fg-muted">Nothing is moving until you do.</span>
            </div>
          )}

          {phase === 'dead' && (
            <RunOverCard
              reason={deathReason(sim.current.deathCause)}
              score={score === 1 ? '1 pipe' : `${score} pipes`}
              // A zero is never a "New best" and gets no "Your best".
              isBest={!onlineBestUnknown && score > 0 && score > (best ?? 0)}
              best={best != null && best > 0 && score <= best
                ? (best === 1 ? '1 pipe' : `${best} pipes`)
                : undefined}
              onRetry={restart}
              onExit={onExit}
              retryKeyHint="Space"
            />
          )}
        </div>
      </div>

      {/* Says which input is live, or Space silently scrolls the pane. */}
      <p className="text-2xs text-fg-muted leading-relaxed">
        {/* A phone has no Space key. */}
        {prefersTouchInput()
          ? 'Tap the playfield to flap. This one is a reflex game — it will not wait for you.'
          : focused
          ? 'Space or Enter to flap. This one is a reflex game — it will not wait for you.'
          : 'Click the playfield (or Tab to it) to play with the keyboard.'}
      </p>

      {/* Only the score and the end of the run. */}
      <span className="sr-only" role="status" aria-live="polite">
        {phase === 'dead' ? `Run over. ${score} pipes cleared.` : `${score} pipes cleared.`}
      </span>
    </div>
  );
}

/** Sized in the markup; the loop only writes `transform`. */
function PipeColumn({ width, height, cap }: { width: number; height: number; cap: 'top' | 'bottom' }) {
  return (
    <div
      className="absolute top-0 left-0"
      style={{ width: width || 0, height: height || 0, background: PIPE_FILL, willChange: 'transform' }}
    >
      <div
        className="absolute"
        style={{
          left: -width * 0.11,
          right: -width * 0.11,
          height: Math.max(3, width * 0.28),
          [cap === 'bottom' ? 'bottom' : 'top']: 0,
          background: PIPE_CAP_FILL,
          borderRadius: 2,
        }}
      />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex flex-col leading-tight">
      <span className="text-2xs text-fg-muted">{label}</span>
      <span className="text-sm font-semibold text-fg tabular-nums">{value}</span>
    </span>
  );
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The engine never calls Math.random: a run is a seed plus flaps, so tests can replay it. */
function newSeed(): number {
  return (Math.random() * 0x7fffffff) | 0;
}
