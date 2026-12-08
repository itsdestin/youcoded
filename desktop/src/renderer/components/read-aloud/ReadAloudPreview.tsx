// Read aloud, practice preview (card #267). WHY this file exists before the feature does: Destin could not
// picture the ways of showing a message being read ("confused about the controls, i think i need to see this"),
// and design pictures must come from the real app (deck rule, 2026-11-23). So the design is drawn INSIDE the real
// chat, switched on only by the workbench's `?readAloud=chip-accent|chip-reply` (workbench-mode.ts). Outside the workbench and the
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
function ChipButton({ title, onClick, tone, children }: { title: string; onClick: () => void; tone: string; children: React.ReactNode }) {
  return (
    <Tooltip text={title}>
      <button type="button" aria-label={title} onClick={onClick} className={`inline-flex h-5 w-5 items-center justify-center rounded-full ${tone}`}>{children}</button>
    </Tooltip>
  );
}

// The Reading chip sits ACROSS the reply's top outline, like a label on a box: the yellow line runs into its sides
// (Destin, 2026-12-08: "i want a chip/bubble like in a, but we need to fix the styling ... better blends into
// message bubble/border"). Two ways of making it part of the reply, side by side:
//   chip-accent — filled with the outline's own yellow, so the chip reads as a knot in the outline.
//   chip-reply  — the reply's own surface, glass included, with the yellow outline around it.
// WHY the chip is drawn BESIDE the bubble (ReadAloudChipHost), not inside it: on wallpaper themes the theme engine
// strips the blur from any .bg-inset inside a reply (a nested blur is wasted work), so the earlier chip showed the
// wallpaper sharp through a tint while the reply around it showed it blurred — the "out of place" look. Outside the
// bubble it takes the very same glass rule the reply does.
const CHIP: Record<ReadAloudVariant, { box: string; glyph: string; button: string }> = {
  'chip-accent': { box: 'bg-accent text-on-accent', glyph: '', button: 'hover:bg-on-accent/20' },
  'chip-reply': { box: 'bg-inset text-fg-2', glyph: 'text-accent', button: 'text-fg-dim hover:text-fg hover:bg-well' },
};

/** The chip, for the reply being read. 24px tall, set LOW on the outline (Destin, 2026-12-03: "offset down a bit"):
 *  the line runs through its upper third (-8px), so it pokes 8px above the reply — clear of a message in the next
 *  turn (~10px away), though two replies back to back (4px apart) still touch. Centred, it touched in Midnight. */
export function ReadAloudChip({ bubbleKey }: { bubbleKey: string }) {
  const r = useReading();
  if (!r || r.key !== bubbleKey || !READ_ALOUD_VARIANT) return null;
  const c = CHIP[READ_ALOUD_VARIANT];
  return (
    <div style={{ top: '-8px' }} className={`absolute right-5 flex h-6 items-center gap-1 rounded-full border-2 border-accent pl-3 pr-1 text-xs leading-none select-none ${c.box}`}>
      <span className={`inline-flex ${c.glyph}`}><SpeakGlyph size={12} /></span>
      <span className="mr-1">Reading</span>
      <ChipButton tone={c.button} title={r.playing ? 'Pause' : 'Play'} onClick={readAloud.toggle}>{r.playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}</ChipButton>
      <ChipButton tone={c.button} title="Stop" onClick={readAloud.stop}><StopGlyph size={12} /></ChipButton>
    </div>
  );
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  const r = useReading();
  return !!r && r.key === bubbleKey;
}

/** The photo: `?readAloud=chip-accent|chip-reply&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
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
