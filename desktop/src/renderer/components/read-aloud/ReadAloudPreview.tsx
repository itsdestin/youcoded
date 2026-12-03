// Read aloud, practice preview (card #267). WHY this file exists before the feature does: Destin could not
// picture the ways of showing a message being read ("confused about the controls, i think i need to see this"),
// and design pictures must come from the real app (deck rule, 2026-11-23). So the design is drawn INSIDE the real
// chat, switched on only by the workbench's `?readAloud=edge|foot` (workbench-mode.ts). Outside the workbench and the
// photo-only build the switch is null, nothing here mounts, and no message carries a Read aloud item. Nothing
// speaks: playing is a timer. He picked the outline (2026-12-02; the box under the message and the floating strip
// were dropped); once its final look is approved this becomes the real component and the practice store goes.
import React from 'react';
import { Tooltip } from '../ui';
import { workbenchReadAloud, type ReadAloudVariant } from '../../workbench-mode';

// ── the practice store: which message is "reading", playing or paused, how far ──────────────
// frozen: the photo's reading shows as playing but does not move, so every picture is the same.
type Reading = { key: string; text: string; playing: boolean; frozen: boolean; progress: number; seconds: number };
let current: Reading | null = null;
const listeners = new Set<() => void>();
let timer: number | null = null;
const emit = () => { for (const l of listeners) l(); };
const set = (next: Reading | null) => { current = next; emit(); tick(); };

/** About 2.5 words a second, like a calm reading voice. */
const secondsFor = (text: string) => Math.max(4, Math.round(text.trim().split(/\s+/).length / 2.5));

// WHY one interval only while playing (performance rule 2): a paused or stopped reading does no work.
function tick() {
  const want = !!current?.playing && !current.frozen;
  if (want && timer === null) {
    timer = window.setInterval(() => {
      if (!current) return;
      const progress = Math.min(1, current.progress + 0.25 / current.seconds);
      set(progress >= 1 ? null : { ...current, progress });
    }, 250);
  } else if (!want && timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

export const readAloud = {
  start(key: string, text: string, opts: { progress?: number; frozen?: boolean } = {}) {
    set({ key, text, playing: true, frozen: !!opts.frozen, progress: opts.progress ?? 0, seconds: secondsFor(text) });
  },
  // Pressing anything thaws the photo's frozen reading, so it behaves like a real one from then on.
  toggle() { if (current) set({ ...current, frozen: false, playing: current.frozen ? false : !current.playing }); },
  stop() { set(null); },
  readingKey: () => current?.key ?? null,
};

function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }
const snapshot = () => current;
function useReading(): Reading | null { return React.useSyncExternalStore(subscribe, snapshot, snapshot); }

/** The switch, read once: it comes from the page address, which never changes while the page is open. */
export const READ_ALOUD_VARIANT: ReadAloudVariant | null = workbenchReadAloud();

// ── glyphs in the app's icon style, drawn small for the pill ──────────────────────────────────────────────────────────
const G = ({ children, size }: { children: React.ReactNode; size: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const SpeakGlyph = ({ size }: { size: number }) => <G size={size}><path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></G>;
const PauseGlyph = ({ size }: { size: number }) => <G size={size}><path d="M8 5v14M16 5v14" /></G>;
const PlayGlyph = ({ size }: { size: number }) => <G size={size}><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = ({ size }: { size: number }) => <G size={size}><rect x="6" y="6" width="12" height="12" rx="2" /></G>;

/** The pill's round buttons: PanelIconButton is 28px, taller than the whole pill. */
function PillButton({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip text={title}>
      <button type="button" aria-label={title} onClick={onClick} className="inline-flex h-5 w-5 items-center justify-center rounded-full text-fg-dim hover:text-fg hover:bg-well">{children}</button>
    </Tooltip>
  );
}

// Two placements of the Reading pill on the outlined reply, drawn side by side because four rounds of describing
// one in words missed (Destin, 2026-12-03: "positioning and border blending need a lot of work ... looks super out
// of place"). Each joins the outline differently:
//   edge   — sits ACROSS the top outline like a label on a box: the yellow line runs into the pill's sides. Pokes
//            ~10px above the reply, so it can touch a reply right above it (they sit 4px apart).
// (A third, "corner" — the pill filling the reply's top-right corner — was dropped before he saw it: the bubble's
// corner curve is 30px, taller than the pill, so the pill can't follow it without being as tall as the one he
// called too big.)
//   foot   — no border of its own: the words and buttons on a line added at the reply's foot; the outline is the frame.
const PLACE: Record<ReadAloudVariant, { box: string; style?: React.CSSProperties }> = {
  edge: { box: 'right-5 h-5 rounded-full border-2 border-accent bg-inset', style: { top: '-11px' } },
  foot: { box: 'left-4 h-6', style: { bottom: '0.5rem' } },
};

/** Mounted inside every reply bubble while the switch is on; draws only on the one being read (the bubble draws
 *  the outline itself, from `useIsReading`, and makes room where the placement needs it). */
export function ReadAloudInBubble({ bubbleKey }: { bubbleKey: string }) {
  const r = useReading();
  if (!r || r.key !== bubbleKey || !READ_ALOUD_VARIANT) return null;
  const p = PLACE[READ_ALOUD_VARIANT];
  return (
    <div style={p.style} className={`absolute flex items-center gap-1 pl-2.5 pr-1 text-xs leading-none text-fg-2 select-none ${p.box}`}>
      <span className="inline-flex text-accent"><SpeakGlyph size={12} /></span>
      <span className="mr-0.5">Reading</span>
      <PillButton title={r.playing ? 'Pause' : 'Play'} onClick={readAloud.toggle}>{r.playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}</PillButton>
      <PillButton title="Stop" onClick={readAloud.stop}><StopGlyph size={12} /></PillButton>
    </div>
  );
}

/** Where the reading reply makes room for the pill (none for edge, which sits on the outline itself). */
export function readingRoom(): React.CSSProperties | undefined {
  if (READ_ALOUD_VARIANT === 'foot') return { paddingBottom: '2.5rem' };
  return undefined;
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  const r = useReading();
  return !!r && r.key === bubbleKey;
}

/** The photo: `?readAloud=edge|foot&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
 *  picture shows a reading in progress. Without it nothing reads until you choose Read aloud. Mounted only when the
 *  switch is on. */
export function ReadAloudDemo() {
  React.useEffect(() => {
    if (new URLSearchParams(location.search).get('readAloudDemo') !== '1') return;
    let tries = 0;
    const t = window.setInterval(() => {
      const els = [...document.querySelectorAll<HTMLElement>('[data-read-key]')].filter((e) => (e.innerText || '').length > 120);
      if (els.length === 0 && ++tries < 40) return;
      window.clearInterval(t);
      const el = els[els.length - 1];
      if (el) readAloud.start(el.dataset.readKey!, el.innerText, { progress: 0.4, frozen: true });
    }, 250);
    return () => window.clearInterval(t);
  }, []);
  return null;
}
