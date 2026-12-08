// Read aloud, practice preview (card #267). WHY this file exists before the feature does: Destin could not
// picture the ways of showing a message being read ("confused about the controls, i think i need to see this"),
// and design pictures must come from the real app (deck rule, 2026-11-23). So the design is drawn INSIDE the real
// chat, switched on only by the workbench's `?readAloud=inside|bottom|left` (workbench-mode.ts). Outside the workbench and the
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

/** The chip's round buttons: PanelIconButton is 28px, taller than the whole chip. */
function ChipButton({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip text={title}>
      <button type="button" aria-label={title} onClick={onClick} className="inline-flex h-5 w-5 items-center justify-center rounded-full text-fg-dim hover:text-fg hover:bg-well">{children}</button>
    </Tooltip>
  );
}

// The Reading chip sits ACROSS the reply's top outline, like a label on a box: the yellow line runs into its sides,
// and the chip is the reply's own surface (Destin, 2026-12-08: picked "Chip in the reply's own colour" over a yellow-
// filled one; "still think we can tighten/polish this a bit").
// WHY the chip is drawn BESIDE the bubble (AssistantTurnBubble's ReadAloudShellOn), not inside it: on wallpaper
// themes the theme engine strips the blur from any .bg-inset inside a reply (a nested blur is wasted work), so a chip
// inside showed the wallpaper sharp through a tint while the reply around it showed it blurred — the "out of place"
// look. Outside the bubble it takes the very same glass rule the reply does.

// Where the chip sits — three different spots, side by side (Destin, 2026-12-08, after the polished across-the-top
// chip: "i still dont like how the reading chip sits on message bubbles"):
//   inside — inside the reply's top-right, clear of the outline; no fill of its own (the reply shows through), a
//            yellow edge. The reply makes room at its top (chipRoom) so it never sits on the text.
//   bottom — across the BOTTOM outline at the left (the right end holds the timestamp, which the chip covered), line
//            through its lower third; pokes 8px into the gap below.
//   left   — across the top outline like before, but at the reply's start (left), clear of the corner curves.
// Every one is 24px tall with the same insides as the polished chip (2026-12-08).
const SPOT: Record<ReadAloudVariant, { box: string; style: React.CSSProperties }> = {
  inside: { box: 'right-4', style: { top: '0.625rem' } },
  bottom: { box: 'left-10 bg-inset', style: { bottom: '-8px' } },
  left: { box: 'left-10 bg-inset', style: { top: '-8px' } },
};

/** The chip, for the reply being read. Drawn BESIDE the bubble (see above), positioned over it. */
export function ReadAloudChip({ bubbleKey }: { bubbleKey: string }) {
  const r = useReading();
  if (!r || r.key !== bubbleKey || !READ_ALOUD_VARIANT) return null;
  const p = SPOT[READ_ALOUD_VARIANT];
  return (
    <div style={p.style} className={`absolute flex h-6 items-center rounded-full border-2 border-accent pl-2.5 pr-1 text-xs leading-none text-fg-2 select-none ${p.box}`}>
      <span className="inline-flex items-center gap-1.5 pr-1.5"><span className="inline-flex text-accent"><SpeakGlyph size={12} /></span>Reading</span>
      <ChipButton title={r.playing ? 'Pause' : 'Play'} onClick={readAloud.toggle}>{r.playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}</ChipButton>
      <ChipButton title="Stop" onClick={readAloud.stop}><StopGlyph size={12} /></ChipButton>
    </div>
  );
}

/** Room the reading reply makes for the chip: only `inside` sits within the reply's text area. Inline on the bubble
 *  because the "pill" bubble style's padding (globals.css) beats a pt- class. */
export function chipRoom(): React.CSSProperties | undefined {
  return READ_ALOUD_VARIANT === 'inside' ? { paddingTop: '2.75rem' } : undefined;
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  const r = useReading();
  return !!r && r.key === bubbleKey;
}

/** The photo: `?readAloud=inside|bottom|left&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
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
