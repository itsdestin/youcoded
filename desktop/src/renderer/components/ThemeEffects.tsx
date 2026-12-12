import { useEffect, useRef } from 'react';
import { useTheme } from '../state/theme-context';
import { useChromeGeometry } from '../hooks/useChromeGeometry';
import { getCapabilities } from '../platform';
import { watchParticleGate } from './particle-gate';
import {
  buildChromeClipPath,
  chromeEdgeFalloff,
  type ChromeRect,
} from './theme-effects-mask';

interface Particle {
  x: number; y: number; speed: number; opacity: number; length: number; size: number;
  /** A custom-image particle's picture, drawn once at its own size (see spriteFor). */
  sprite?: HTMLCanvasElement; spriteOf?: HTMLImageElement;
}

// WHY a pre-drawn picture per particle (card #351, measured 2026-12-12): drawing a theme's SVG particle straight onto
// the canvas makes the browser re-draw the vector image from scratch every time — 35 particles x 30 frames was ~1,000
// SVG redraws a second, a steady load on the page. Each particle keeps a tiny bitmap of the image drawn once at that
// particle's own size, and the frame only copies it, which looks the same.
function spriteFor(p: Particle, img: HTMLImageElement): CanvasImageSource {
  if (p.sprite && p.spriteOf === img) return p.sprite;
  const px = Math.max(1, Math.ceil(p.size));
  const sprite = document.createElement('canvas');
  sprite.width = px;
  sprite.height = px;
  const sctx = sprite.getContext('2d');
  // No 2D context (out of memory, a test DOM): draw the image directly, as before.
  if (!sctx) return img;
  sctx.drawImage(img, 0, 0, p.size, p.size);
  p.sprite = sprite;
  p.spriteOf = img;
  return sprite;
}

function drawRain(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  w: number, h: number,
  rainColor: string,
  getMul: (p: Particle) => number,
) {
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = rainColor;
  ctx.lineWidth = 1;
  for (const p of particles) {
    ctx.globalAlpha = p.opacity * getMul(p);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x - 1, p.y + p.length);
    ctx.stroke();
    p.y += p.speed;
    if (p.y > h) { p.y = -p.length; p.x = Math.random() * w; }
  }
  ctx.globalAlpha = 1;
}

function drawDust(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  w: number, h: number,
  accent: string,
  getMul: (p: Particle) => number,
) {
  ctx.clearRect(0, 0, w, h);
  for (const p of particles) {
    ctx.globalAlpha = p.opacity * getMul(p);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1, 0, Math.PI * 2);
    ctx.fill();
    p.y -= p.speed * 0.3;
    p.x += Math.sin(p.y * 0.02) * 0.5;
    if (p.y < 0) { p.y = h; p.x = Math.random() * w; }
  }
  ctx.globalAlpha = 1;
}

function drawEmber(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  w: number, h: number,
  accent: string,
  getMul: (p: Particle) => number,
) {
  ctx.clearRect(0, 0, w, h);
  const t = Date.now() * 0.001;
  for (const p of particles) {
    ctx.globalAlpha = p.opacity * 0.8 * getMul(p);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
    ctx.fill();
    p.y -= p.speed;
    p.x += Math.sin(t + p.length) * 0.8;
    p.opacity -= 0.002;
    if (p.y < 0 || p.opacity <= 0) {
      p.y = h + 10; p.x = Math.random() * w;
      p.opacity = Math.random() * 0.5 + 0.2;
    }
  }
  ctx.globalAlpha = 1;
}

function drawSnow(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  w: number, h: number,
  accent: string,
  getMul: (p: Particle) => number,
) {
  ctx.clearRect(0, 0, w, h);
  const t = Date.now() * 0.0005;
  for (const p of particles) {
    ctx.globalAlpha = p.opacity * getMul(p);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.length * 0.15 + 1, 0, Math.PI * 2);
    ctx.fill();
    p.y += p.speed * 0.4;
    p.x += Math.sin(t + p.length) * 0.6;
    if (p.y > h) { p.y = -5; p.x = Math.random() * w; }
  }
  ctx.globalAlpha = 1;
}

function drawCustom(
  ctx: CanvasRenderingContext2D,
  particles: Particle[],
  w: number, h: number,
  img: HTMLImageElement,
  drift: number,
  getMul: (p: Particle) => number,
) {
  ctx.clearRect(0, 0, w, h);
  const t = Date.now() * 0.001;
  for (const p of particles) {
    ctx.globalAlpha = p.opacity * getMul(p);
    const sprite = spriteFor(p, img);
    if (sprite === img) ctx.drawImage(img, p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
    else ctx.drawImage(sprite, p.x - p.size / 2, p.y - p.size / 2);
    p.y -= p.speed * 0.5;
    p.x += Math.sin(t + p.length) * drift;
    if (p.y < -p.size) {
      p.y = h + p.size;
      p.x = Math.random() * w;
    }
  }
  ctx.globalAlpha = 1;
}

const DEFAULT_PARTICLE_COUNT = 60;

// Particle cadence. The draw loop was previously a requestAnimationFrame chain
// that woke at the display's refresh rate (180/sec on a 180Hz panel) and
// early-returned 5 of 6 wakeups to cap DRAWING at ~30fps — the cap saved the
// paint cost but still paid the full-rate wakeup churn (2026-07-30 idle-CPU
// investigation: the per-frame wakeup chain is the dominant animation cost).
// A 33ms interval produces the same 30fps particle motion with the timer
// matched to the work. Ambient particles don't need more.
const FRAME_MS = 33;

export default function ThemeEffects() {
  const { activeTheme, reducedEffects } = useTheme();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const particlesRef = useRef<Particle[]>([]);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const chromeRects = useChromeGeometry();
  // Mirror the latest rects into a ref so the rAF closure (which is set
  // up once per [preset, ...] change) can read fresh values without
  // re-creating the animation loop on every chrome resize.
  const chromeRectsRef = useRef<ChromeRect[]>([]);
  useEffect(() => {
    chromeRectsRef.current = chromeRects;
  }, [chromeRects]);

  const effects = activeTheme?.effects;
  const preset = effects?.particles ?? 'none';
  const accent = activeTheme?.tokens?.accent ?? '#888888';
  const particleCount = effects?.['particle-count'] ?? DEFAULT_PARTICLE_COUNT;
  const particleSpeed = effects?.['particle-speed'] ?? 1.0;
  const particleDrift = effects?.['particle-drift'] ?? 0.5;
  const sizeRange = effects?.['particle-size-range'] ?? [8, 16] as [number, number];
  const shapeSrc = effects?.['particle-shape'];

  // Load custom SVG particle image
  useEffect(() => {
    if (preset !== 'custom' || !shapeSrc) {
      imgRef.current = null;
      return;
    }
    const img = new Image();
    img.src = shapeSrc;
    img.onload = () => { imgRef.current = img; };
    img.onerror = () => { imgRef.current = null; };
  }, [preset, shapeSrc]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || preset === 'none' || reducedEffects) {
      if (animRef.current !== null) { clearInterval(animRef.current); animRef.current = null; }
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let resizeRafId: number | null = null;
    const resize = () => {
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
      });
    };
    // Initial size set synchronously (no throttle needed)
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    window.addEventListener('resize', resize);

    // Initialize particles
    particlesRef.current = Array.from({ length: particleCount }, () => ({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height,
      speed: (Math.random() * 2 + 1) * particleSpeed,
      opacity: Math.random() * 0.4 + 0.1,
      length: Math.random() * 15 + 5,
      size: Math.random() * (sizeRange[1] - sizeRange[0]) + sizeRange[0],
    }));

    const rainColor = accent + '40';
    const FADE_DISTANCE = 24; // px — soft falloff band around every chrome rect
    let running = false;
    const draw = () => {
      const w = canvas.width;
      const h = canvas.height;
      const rects = chromeRectsRef.current;
      const getMul = (p: Particle) => chromeEdgeFalloff(p.x, p.y, rects, FADE_DISTANCE);
      if (preset === 'rain') drawRain(ctx, particlesRef.current, w, h, rainColor, getMul);
      else if (preset === 'dust') drawDust(ctx, particlesRef.current, w, h, accent, getMul);
      else if (preset === 'ember') drawEmber(ctx, particlesRef.current, w, h, accent, getMul);
      else if (preset === 'snow') drawSnow(ctx, particlesRef.current, w, h, accent, getMul);
      else if (preset === 'custom' && imgRef.current) {
        drawCustom(ctx, particlesRef.current, w, h, imgRef.current, particleDrift, getMul);
      }
    };
    const startAnim = () => {
      if (running) return;
      running = true;
      draw(); // first frame after resume draws immediately
      animRef.current = setInterval(draw, FRAME_MS);
    };
    const stopAnim = () => {
      if (!running) return;
      running = false;
      if (animRef.current !== null) { clearInterval(animRef.current); animRef.current = null; }
    };
    // Pause when the window is hidden (minimized / fully occluded) — themes that combine particles with chrome glass
    // otherwise keep re-blurring the header, status bar and input bar 24/7 — AND, on desktop, while another app has
    // focus (Destin, 2026-11-30: particles were ~a third of a core at idle; see particle-gate.ts).
    // One still frame now, so a window opened behind another app (or a screenshot of an unfocused page) shows the
    // particles held in place rather than none at all (fresh review, 2026-11-30).
    draw();
    const stopGate = watchParticleGate((run) => (run ? startAnim() : stopAnim()), getCapabilities().nativeWindows);

    return () => {
      stopGate();
      stopAnim();
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      window.removeEventListener('resize', resize);
    };
  }, [preset, accent, particleCount, particleSpeed, particleDrift, sizeRange[0], sizeRange[1], reducedEffects]);

  if (preset === 'none' || reducedEffects) return null;

  // Build the clip-path once per render (mask the chrome panels out of the
  // canvas). Read window dimensions inline — useChromeGeometry's resize
  // listener already triggers a re-render whenever chrome geometry changes.
  const chromeMaskPath = buildChromeClipPath(
    {
      width: typeof window !== 'undefined' ? window.innerWidth : 1280,
      height: typeof window !== 'undefined' ? window.innerHeight : 720,
    },
    chromeRects,
  );

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'fixed',
        top: 0, left: 0, right: 0, bottom: 0,
        // Behind chat bubbles / chrome, above #theme-bg / #theme-pattern via DOM
        // order. At z-index: 0 particles rendered IN FRONT of bubble text, hurting
        // readability on wallpaper themes.
        zIndex: -1,
        pointerEvents: 'none',
        opacity: 0.6,
        // Mask out glassmorphism chrome regions so their backdrop-filter
        // sees a static gradient (cached blur) instead of a per-frame
        // canvas update (forced re-blur). See theme-effects-mask.ts.
        clipPath: chromeMaskPath,
        WebkitClipPath: chromeMaskPath,
      }}
      aria-hidden="true"
    />
  );
}
