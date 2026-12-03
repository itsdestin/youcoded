// Read aloud, practice preview (card #267). WHY this file exists before the feature does: Destin could not
// picture the ways of showing a message being read ("confused about the controls, i think i need to see this"),
// and design pictures must come from the real app (deck rule, 2026-11-23). So the design is drawn INSIDE the real
// chat, switched on only by the workbench's `?readAloud=outline` (workbench-mode.ts). Outside the workbench and the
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

// ── glyphs in the app's icon style, drawn small for the 16px tab ────────────────────────────
const G = ({ children }: { children: React.ReactNode }) => (
  <svg width={10} height={10} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const SpeakGlyph = () => <G><path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></G>;
const PauseGlyph = () => <G><path d="M8 5v14M16 5v14" /></G>;
const PlayGlyph = () => <G><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = () => <G><rect x="6" y="6" width="12" height="12" rx="2" /></G>;

/** The tab's small buttons: PanelIconButton is 28px, taller than the whole 16px tab. */
function TabButton({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip text={title}>
      <button type="button" aria-label={title} onClick={onClick} className="inline-flex h-4 w-4 items-center justify-center rounded hover:bg-on-accent/20">{children}</button>
    </Tooltip>
  );
}

/** Mounted inside every reply bubble while the switch is on; draws only on the one being read (the bubble draws
 *  the outline itself, from `useIsReading`).
 *  WHY a tab hanging DOWN from the bubble's top edge, filled with the outline's colour (Destin, 2026-12-02: "half as
 *  tall", "blend into the outline of the text bubble", "shouldn't overlap the bubble above, but we also cant change
 *  the spacing"): two replies in a row sit only 4px apart (py-0.5 each), so anything poking above the bubble would
 *  touch the one above. Hanging inside the bubble's top padding it never leaves the bubble, and the accent fill
 *  joins the accent ring so the two read as one shape. 16px tall: half the old 34px pill. */
export function ReadAloudInBubble({ bubbleKey }: { bubbleKey: string }) {
  const r = useReading();
  if (!r || r.key !== bubbleKey) return null;
  return (
    <div className="absolute top-0 right-6 flex h-4 items-center gap-0.5 rounded-b-md bg-accent pl-1.5 pr-0.5 text-on-accent text-2xs leading-none select-none">
      <span className="inline-flex mr-0.5"><SpeakGlyph /></span>
      <span className="mr-0.5">Reading</span>
      <TabButton title={r.playing ? 'Pause' : 'Play'} onClick={readAloud.toggle}>{r.playing ? <PauseGlyph /> : <PlayGlyph />}</TabButton>
      <TabButton title="Stop" onClick={readAloud.stop}><StopGlyph /></TabButton>
    </div>
  );
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  const r = useReading();
  return !!r && r.key === bubbleKey;
}

/** The photo: `?readAloud=outline&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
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
