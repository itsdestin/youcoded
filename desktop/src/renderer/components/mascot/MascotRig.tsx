import React, { useEffect, useMemo, useRef, useState } from 'react';
import { sanitizeRigSvg } from './sanitize-rig-svg';
import { DEFAULT_BUDDY_RIG } from './default-buddy-rig';
import { bodyLoopAt, type BodyLoop } from './rig-body-loop';
import {
  POSES, LIMB_IDS, BLINK_CFG, FACE_FALLBACK, IDLE_BODY_LOOP, parsePivot, defaultPivot,
  stepSpring, isSettled, dragTargets, idleSway, waveSway,
  type PoseName, type FaceName, type SpringState, type RigPartId, type MotionStyle,
} from './mascot-poses';

export interface RigMotion { vx: number; vy: number; dragging: boolean; }

interface MascotRigProps {
  /** theme-asset:// URL of the theme's rig; null = the bundled default. */
  svgUrl: string | null;
  pose: PoseName;
  /** Drag velocity, a ref so pointermove never re-renders. Normalized to the 80px window scale. */
  motionRef: React.MutableRefObject<RigMotion>;
  /** Disables blink, springs and idle loops; pose changes remain. */
  reducedEffects: boolean;
  motionStyle?: MotionStyle;
  /** 0.5–2× on idle amplitude, sway and twitches. */
  intensity?: number;
  /** The floating buddy hit-tests painted shapes; decorative rigs stay click-through. */
  hitTestable?: boolean;
}

interface Parts {
  /** The svg these parts were indexed from (see ensureParts). */
  svg: SVGSVGElement;
  root: SVGGElement | null;
  byId: Map<RigPartId, SVGGElement>;
  // Face groups; absent ones simply don't swap.
  faces: Partial<Record<FaceName | 'blink', SVGGElement>>;
  pupils: SVGGElement[];
  /** Slots that move with the body but are drawn OUTSIDE #rig-body (e.g. #slot-hat). */
  bodyFollowers: SVGGElement[];
}

// The limbs plus the tail, which trails off the left-leg target.
const SPRING_IDS = [...LIMB_IDS, 'rig-tail'] as const;
type SpringId = (typeof SPRING_IDS)[number];


/**
 * Renders a theme (or default) rig and animates it: one spring per part whose target is the
 * pose plus drag trail or idle sway, so pose changes ride the physics; a body loop on
 * #rig-root; blinking; curious pupils follow the cursor.
 */
export function MascotRig({
  svgUrl, pose, motionRef, reducedEffects, motionStyle = 'chill', intensity = 1, hitTestable = false,
}: MascotRigProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [svgHtml, setSvgHtml] = useState<string | null>(null);
  // WHY memo: React reassigns innerHTML when this object changes identity, destroying the
  // animated SVG on every blink.
  const svgMarkup = useMemo(() => svgHtml ? { __html: svgHtml } : undefined, [svgHtml]);
  const partsRef = useRef<Parts | null>(null);
  const springsRef = useRef<Map<SpringId, SpringState>>(new Map());
  // `<partId>:tx` / `<partId>:ty`.
  const transSpringsRef = useRef<Map<string, SpringState>>(new Map());
  const poseRef = useRef<PoseName>(pose);
  poseRef.current = pose;
  const styleRef = useRef<MotionStyle>(motionStyle);
  styleRef.current = motionStyle;
  const intensityRef = useRef(intensity);
  intensityRef.current = intensity;
  const [blinking, setBlinking] = useState(false);
  // Cursor-relative pupil offset (viewBox px).
  const pupilRef = useRef({ x: 0, y: 0 });

  useEffect(() => {
    let alive = true;
    if (!svgUrl) {
      setSvgHtml(sanitizeRigSvg(DEFAULT_BUDDY_RIG));
      return;
    }
    // Sanitization is the security boundary (sanitize-rig-svg).
    fetch(svgUrl)
      .then((r) => r.text())
      .then((text) => { if (alive) setSvgHtml(sanitizeRigSvg(text) ?? sanitizeRigSvg(DEFAULT_BUDDY_RIG)); })
      .catch(() => { if (alive) setSvgHtml(sanitizeRigSvg(DEFAULT_BUDDY_RIG)); });
    return () => { alive = false; };
  }, [svgUrl]);

  // Keyed on the actual svg element, not effect timing: React can rebuild the host div with
  // the same innerHTML, and writes would then land on the detached svg. Callers run
  // ensureParts() before touching parts.
  const ensureParts = (): Parts | null => {
    const svg = hostRef.current?.querySelector('svg');
    if (!svg) { partsRef.current = null; return null; }
    if (partsRef.current?.svg === svg) return partsRef.current;
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    const byId = new Map<RigPartId, SVGGElement>();
    const allIds: RigPartId[] = [...LIMB_IDS, 'rig-tail', 'rig-body'];
    for (const id of allIds) {
      const el = svg.querySelector<SVGGElement>(`#${id}`);
      if (!el) continue;
      byId.set(id, el);
      if (id === 'rig-body') {
        // Bottom-centre origin: a settling body stays standing on the same spot.
        try {
          const b = el.getBBox();
          (el.style as unknown as Record<string, string>).transformBox = 'view-box';
          el.style.transformOrigin = `${b.x + b.width / 2}px ${b.y + b.height}px`;
        } catch { /* jsdom has no getBBox */ }
        continue;
      }
      const pivot = parsePivot(el.getAttribute('data-pivot'))
        ?? (() => { try { return defaultPivot(id, el.getBBox()); } catch { return null; } })();
      if (pivot) {
        // view-box so transform-origin matches the data-pivot coordinates.
        (el.style as unknown as Record<string, string>).transformBox = 'view-box';
        el.style.transformOrigin = `${pivot.x}px ${pivot.y}px`;
      }
    }
    const faces: Parts['faces'] = {};
    for (const name of ['idle', 'welcome', 'curious', 'shocked', 'dizzy', 'blink', 'happy', 'shutdown'] as const) {
      const el = svg.querySelector<SVGGElement>(`#rig-face-${name}`);
      if (el) faces[name] = el;
    }
    const root = svg.querySelector<SVGGElement>('#rig-root');
    if (root) (root.style as unknown as Record<string, string>).transformBox = 'view-box';
    // A hat or ears in a slot outside #rig-body must take the body's transform about its origin.
    const bodyEl = byId.get('rig-body');
    const bodyFollowers: SVGGElement[] = [];
    if (bodyEl) {
      for (const id of ['slot-hat', 'slot-eyewear']) {
        const el = svg.querySelector<SVGGElement>(`#${id}`);
        if (!el || bodyEl.contains(el)) continue;
        (el.style as unknown as Record<string, string>).transformBox = 'view-box';
        el.style.transformOrigin = bodyEl.style.transformOrigin;
        bodyFollowers.push(el);
      }
    }
    partsRef.current = {
      svg,
      root,
      byId,
      faces,
      pupils: Array.from(svg.querySelectorAll<SVGGElement>('.pupil')),
      bodyFollowers,
    };
    // Springs survive a re-index: React rebuilds the DOM on pose changes, and fresh springs
    // would start at the target, so nothing would animate. A spring belongs to a part id.
    applyPose(partsRef.current, poseRef.current, blinking, true, {
      rot: springsRef.current, trans: transSpringsRef.current,
    });
    applyLimbVisibility(partsRef.current, poseRef.current);
    applyLoopClass(partsRef.current);
    return partsRef.current;
  };

  // Which body loop the 30 fps update draws (null = still). WHY not CSS keyframes: a smooth CSS
  // loop repaints at the panel's full refresh rate (see rig-body-loop.ts).
  const bodyLoopRef = useRef<{ loop: BodyLoop; ms?: number } | null>(null);
  const applyLoopClass = (parts: Parts): void => {
    const { root } = parts;
    if (!root) return;
    const p = poseRef.current;
    bodyLoopRef.current = reducedEffects || p.startsWith('peek') // peeking bodies hold still
      ? null
      : p === 'dizzy' ? { loop: 'dizzy' } : IDLE_BODY_LOOP[styleRef.current];
    if (!bodyLoopRef.current) { root.style.transform = ''; root.style.transformOrigin = ''; }
  };

  useEffect(() => {
    ensureParts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [svgHtml]);

  useEffect(() => {
    const parts = ensureParts();
    if (!parts) return;
    applyFace(parts, pose, blinking);
    applyLimbVisibility(parts, pose);
    // The body is not spring-driven, so write it on EVERY pose change.
    applyBody(parts, pose, false);
    if (reducedEffects) applyPose(parts, pose, blinking, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pose, blinking, reducedEffects, svgHtml]);

  useEffect(() => {
    const parts = ensureParts();
    if (parts) applyLoopClass(parts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [motionStyle, intensity, reducedEffects, pose, svgHtml]);

  useEffect(() => {
    if (reducedEffects) return;
    let closeTimer: NodeJS.Timeout | null = null;
    let openTimer: NodeJS.Timeout | null = null;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      // styleRef so a style switch applies next cycle without restarting the loop.
      const [minGap, range, closedMs] = BLINK_CFG[styleRef.current];
      closeTimer = setTimeout(() => {
        const face = POSES[poseRef.current].face;
        if (!motionRef.current.dragging && face !== 'shocked' && face !== 'dizzy' && partsRef.current?.faces.blink) {
          setBlinking(true);
          openTimer = setTimeout(() => { setBlinking(false); schedule(); }, closedMs);
        } else {
          schedule();
        }
      }, minGap + Math.random() * range);
    };
    schedule();
    return () => {
      stopped = true;
      if (closeTimer) clearTimeout(closeTimer);
      if (openTimer) clearTimeout(openTimer);
      setBlinking(false);
    };
  }, [reducedEffects, motionRef]);

  // Listen only while the pose's face is curious, the one face that follows the cursor.
  const curiousFace = POSES[pose]?.face === 'curious';
  useEffect(() => {
    if (reducedEffects || !curiousFace) return;
    const onMove = (e: PointerEvent) => {
      const host = hostRef.current;
      const parts = partsRef.current;
      if (!host || !parts || !parts.pupils.length) return;
      const r = host.getBoundingClientRect();
      if (!r.width) return;
      const nx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / r.width));
      const ny = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / r.height));
      pupilRef.current = { x: nx * 0.55, y: ny * 0.4 };
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [reducedEffects, curiousFace]);

  // Unified spring loop, dual-rate for CPU: a 33ms interval drives idle motion, and rAF runs
  // only while dragging (idle sway never parks, so rAF alone would burn a core at 180Hz). The
  // interval is the wake source and stops only while the document is hidden.
  useEffect(() => {
    if (reducedEffects) return;
    const IDLE_TICK_MS = 33;
    let raf = 0;
    let rafActive = false;
    let last = performance.now();
    let twitchIn = 1200;
    // Force one write after a pose change: a pose can change only tx/ty, which a parked spring
    // would skip.
    let lastPose: PoseName | null = null;
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      const parts = ensureParts();
      if (!parts) return;
      const m = motionRef.current;
      const style = styleRef.current;
      const I = intensityRef.current;
      const poseName = poseRef.current;
      const poseChanged = lastPose !== poseName;
      lastPose = poseName;
      const def = POSES[poseName];
      const drag = m.dragging ? dragTargets(m.vx, m.vy) : null;
      const sway = m.dragging ? null : idleSway(now, style, I);
      if (style === 'hyper' && !m.dragging) {
        twitchIn -= dt;
        if (twitchIn <= 0) {
          const id = SPRING_IDS[Math.floor(Math.random() * SPRING_IDS.length)];
          const s = springsRef.current.get(id);
          if (s && parts.byId.has(id)) s.velocity += (60 + Math.random() * 140) * (Math.random() < 0.5 ? -1 : 1) * I;
          twitchIn = 700 + Math.random() * 1700;
        }
      }
      for (const id of SPRING_IDS) {
        const el = parts.byId.get(id);
        if (!el) continue;
        const pp = def.parts[id] ?? {};
        const base = pp.rotate ?? 0;
        let offs = 0;
        if (drag) {
          offs = id === 'rig-tail' ? drag['rig-leg-left'] * 0.8 : (drag[id as (typeof LIMB_IDS)[number]] ?? 0);
        } else {
          offs = sway?.[id] ?? 0;
          // Welcome wave on the right arm's spring: published rigs have no wave wrapper.
          if (def.wave && id === 'rig-arm-right') offs += waveSway(now);
        }
        const target = base + offs;
        // Translation springs, same tuning as rotation.
        let transMoving = false;
        for (const [axis, want] of [['tx', pp.tx ?? 0], ['ty', pp.ty ?? 0]] as const) {
          const key = `${id}:${axis}`;
          let ts = transSpringsRef.current.get(key);
          if (!ts) { ts = { value: want, velocity: 0 }; transSpringsRef.current.set(key, ts); }
          if (isSettled(ts, want)) { ts.value = want; ts.velocity = 0; continue; }
          const n = stepSpring(ts, want, dt);
          ts.value = n.value;
          ts.velocity = n.velocity;
          transMoving = true;
        }
        let s = springsRef.current.get(id);
        if (!s) { s = { value: base, velocity: 0 }; springsRef.current.set(id, s); }
        // Parked means the slide as well as the swing, or a translate-only pose teleports.
        if (!poseChanged && !transMoving && s.value === target && isSettled(s, target)) continue;
        const next = stepSpring(s, target, dt);
        s.value = next.value;
        s.velocity = next.velocity;
        el.style.transition = 'none';
        const tx = transSpringsRef.current.get(`${id}:tx`)?.value ?? (pp.tx ?? 0);
        const ty = transSpringsRef.current.get(`${id}:ty`)?.value ?? (pp.ty ?? 0);
        el.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) rotate(${s.value.toFixed(2)}deg)`;
      }
      const loop = bodyLoopRef.current;
      if (loop && parts.root) {
        const b = bodyLoopAt(loop.loop, now, intensityRef.current, loop.ms);
        parts.root.style.transformOrigin = b.origin;
        parts.root.style.transform = b.transform;
      }
      // Relax when a drag pauses mid-hold.
      if (m.dragging) { m.vx *= 0.85; m.vy *= 0.85; }
      if (parts.pupils.length && def.face === 'curious') {
        const p = pupilRef.current;
        for (const el of parts.pupils) {
          (el.style as unknown as Record<string, string>).transformBox = 'view-box';
          el.style.transform = `translate(${p.x.toFixed(2)}px, ${p.y.toFixed(2)}px)`;
        }
      }
    };
    // Alive only while dragging.
    const rafTick = (now: number) => {
      if (!motionRef.current.dragging) { rafActive = false; return; }
      raf = requestAnimationFrame(rafTick);
      step(now);
    };
    const idleTick = () => {
      if (motionRef.current.dragging) {
        if (!rafActive) { rafActive = true; raf = requestAnimationFrame(rafTick); }
        return; // rAF owns step() while dragging
      }
      step(performance.now());
    };
    // Pause while hidden: rig loops are deliberately exempt from steps() quantization, so this
    // keeps a minimized window from animating. visibilityState, not focus: a second monitor is visible.
    let idleTimer: ReturnType<typeof setInterval> | null = null;
    const startIdle = () => {
      if (idleTimer !== null) return;
      // Reset the clock first, or resuming feeds stepSpring the whole hidden gap.
      last = performance.now();
      idleTimer = setInterval(idleTick, IDLE_TICK_MS);
      step(performance.now()); // paint now, not 33ms late
    };
    const stopIdle = () => {
      if (idleTimer === null) return;
      clearInterval(idleTimer);
      idleTimer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') startIdle();
      else stopIdle();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (document.visibilityState === 'visible') startIdle();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stopIdle();
      cancelAnimationFrame(raf);
    };
  }, [reducedEffects, motionRef]);

  return (
    <div
      ref={hostRef}
      // elementFromPoint skips shapes inheriting pointer-events 'none'; only the buddy opts in.
      style={{ width: '100%', height: '100%', pointerEvents: hitTestable ? 'auto' : 'none' }}
      dangerouslySetInnerHTML={svgMarkup}
    />
  );
}

/** The body eases with a transition, not a spring: an overshoot reads as a flinch. */
function applyBody(parts: Parts, pose: PoseName, instant: boolean): void {
  const def = POSES[pose];
  const el = parts.byId.get('rig-body');
  if (el) {
    const p = def.parts['rig-body'] ?? {};
    // Slow heavy settle into sleep, quick waking with overshoot.
    const asleep = pose === 'sleep';
    const transition = instant
      ? 'none'
      : asleep
        ? 'transform 620ms cubic-bezier(.32,.02,.28,1)'
        : 'transform 300ms cubic-bezier(.2,1.5,.4,1)';
    const transform = `translate(${p.tx ?? 0}px, ${p.ty ?? 0}px) rotate(${p.rotate ?? 0}deg) scale(${p.scale ?? 1})`;
    for (const target of [el, ...parts.bodyFollowers]) {
      target.style.transition = transition;
      target.style.transform = transform;
    }
  }
}

/** Direct pose write: initial mount and reduced effects. */
function applyPose(
  parts: Parts,
  pose: PoseName,
  blinking: boolean,
  instant: boolean,
  // Start from where the springs hold the limbs, or a re-index pops to the final pose for a
  // frame before animating.
  live?: { rot: Map<SpringId, SpringState>; trans: Map<string, SpringState> },
): void {
  const def = POSES[pose];
  for (const [id, el] of parts.byId) {
    if (id === 'rig-body') continue;
    const p = def.parts[id] ?? {};
    const rot = live?.rot.get(id as SpringId)?.value ?? p.rotate ?? 0;
    const tx = live?.trans.get(`${id}:tx`)?.value ?? p.tx ?? 0;
    const ty = live?.trans.get(`${id}:ty`)?.value ?? p.ty ?? 0;
    el.style.transition = instant ? 'none' : 'transform 180ms ease-out';
    el.style.transform = `translate(${tx}px, ${ty}px) rotate(${rot}deg)`;
  }
  applyBody(parts, pose, instant);
  applyFace(parts, pose, blinking);
}

/**
 * Visibility is discrete (side-peek hides the arms; edge mittens stand in). The spring loop
 * never touches display.
 */
function applyLimbVisibility(parts: Parts, pose: PoseName): void {
  const def = POSES[pose];
  for (const id of LIMB_IDS) {
    const el = parts.byId.get(id);
    if (el) el.style.display = def.parts[id]?.hidden ? 'none' : '';
  }
}

function applyFace(parts: Parts, pose: PoseName, blinking: boolean): void {
  const def = POSES[pose];
  // Blink overlays the face, except eyes-wide and eyes-shut (sleep) poses.
  const asked: FaceName | 'blink' =
    blinking && parts.faces.blink && def.face !== 'shocked' && def.face !== 'dizzy' ? 'blink' : def.face;
  // Resolve against what the rig HAS: older rigs lack newer faces and would go blank
  // (FACE_FALLBACK); any face beats none. Not a type predicate, or `asked` narrows to never.
  const has = (n: FaceName | 'blink'): boolean => !!parts.faces[n];
  const want: FaceName | 'blink' | undefined = has(asked)
    ? asked
    : FACE_FALLBACK[asked].find(has) ?? (Object.keys(parts.faces)[0] as FaceName | 'blink' | undefined);
  for (const [name, el] of Object.entries(parts.faces)) {
    (el as SVGGElement).style.display = name === want ? '' : 'none';
  }
}
