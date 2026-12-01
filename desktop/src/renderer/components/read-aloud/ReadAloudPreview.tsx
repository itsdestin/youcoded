// Read aloud, practice preview (card #267). WHY this file exists before the feature does: Destin could not
// picture the three ways of showing a message being read ("confused about the controls, i think i need to see
// this"), and design pictures must come from the real app (deck rule, 2026-11-23). So the three designs are drawn
// INSIDE the real chat, switched on only by the workbench's `?readAloud=player-line|outline|float`
// (workbench-mode.ts). Outside the workbench and the photo-only build the switch is null, nothing here mounts,
// and no message carries a Read aloud item. Nothing speaks: playing is a timer that fills the wave.
// When he picks one, the winner becomes the real component and the losers and this store go.
import React from 'react';
import { PanelIconButton } from '../panel-icon-button';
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

// ── the shared bits: glyphs in the app's icon style, the wave, the time ─────────────────────
const G = ({ children }: { children: React.ReactNode }) => (
  <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const SpeakGlyph = () => <G><path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></G>;
const PauseGlyph = () => <G><path d="M8 5v14M16 5v14" /></G>;
const PlayGlyph = () => <G><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = () => <G><rect x="6" y="6" width="12" height="12" rx="2" /></G>;

const BARS = Array.from({ length: 56 }, (_, i) => 0.25 + 0.75 * Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.31 + 1)));
function Wave({ progress }: { progress: number }) {
  return (
    <div role="progressbar" aria-label="How far it has read" aria-valuenow={Math.round(progress * 100)} className="flex flex-1 min-w-0 items-center gap-[2px]" style={{ height: 18 }}>
      {BARS.map((b, i) => (
        <span key={i} className={`flex-1 rounded-full ${i / BARS.length < progress ? 'bg-accent' : 'bg-fg-faint'}`} style={{ height: `${Math.round(b * 100)}%`, minWidth: 2 }} />
      ))}
    </div>
  );
}
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function PauseStop({ r }: { r: Reading }) {
  const showPlaying = r.playing;
  return (
    <>
      <PanelIconButton title={showPlaying ? 'Pause' : 'Play'} onClick={readAloud.toggle} glyph={showPlaying ? <PauseGlyph /> : <PlayGlyph />} />
      <PanelIconButton title="Stop" onClick={readAloud.stop} glyph={<StopGlyph />} />
    </>
  );
}

// ── the three designs ───────────────────────────────────────────────────────────────────────
/** Mounted at the foot of every assistant bubble while the switch is on; draws only on the one being read.
 *  player-line: the approved sound card's play line under the text. outline: a pill on the bubble's corner
 *  (the bubble draws the outline itself, from `useIsReading`). float: nothing here (ReadAloudFloat). */
export function ReadAloudInBubble({ bubbleKey }: { bubbleKey: string }) {
  const r = useReading();
  if (!r || r.key !== bubbleKey) return null;
  if (READ_ALOUD_VARIANT === 'player-line') {
    return (
      <div className="mt-2 flex items-center gap-2 border-t border-edge-dim pt-2 select-none">
        <PanelIconButton title={r.playing ? 'Pause' : 'Play'} onClick={readAloud.toggle} glyph={r.playing ? <PauseGlyph /> : <PlayGlyph />} />
        <Wave progress={r.progress} />
        <span className="text-2xs tabular-nums shrink-0 text-fg-muted">{clock(r.progress * r.seconds)} / {clock(r.seconds)}</span>
        <PanelIconButton title="Stop" onClick={readAloud.stop} glyph={<StopGlyph />} />
      </div>
    );
  }
  if (READ_ALOUD_VARIANT === 'outline') {
    return (
      <div className="panel-glass absolute -top-4 right-3 flex items-center gap-0.5 rounded-full border border-edge-dim bg-inset pl-2.5 pr-1 py-0.5 shadow-lg text-2xs text-fg-2 select-none">
        <span className="inline-flex text-fg-dim mr-1"><SpeakGlyph /></span>
        <span className="mr-1">Reading</span>
        <PauseStop r={r} />
      </div>
    );
  }
  return null;
}

/** True while this bubble is being read — the outline design rings the bubble. */
export function useIsReading(bubbleKey: string): boolean {
  const r = useReading();
  return !!r && r.key === bubbleKey;
}

/** float: the chat's "Jump to bottom" pill look, carrying the player, floating at the TOP of the chat (the
 *  bottom belongs to the message box and Jump to bottom); it stays in view while you scroll, and its words take
 *  you back to the message. */
export function ReadAloudFloat() {
  const r = useReading();
  if (READ_ALOUD_VARIANT !== 'float' || !r) return null;
  const goTo = () => document.querySelector(`[data-read-key="${CSS.escape(r.key)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const start = r.text.trim().replace(/\s+/g, ' ');
  return (
    <div
      // WHY the measured top: the chat pane runs under the header; --top-chrome-bottom is where the header ends
      // (the empty-chat hint uses the same), so the pill sits just below it.
      style={{ top: 'calc(var(--top-chrome-bottom, 3rem) + 0.5rem)' }}
      className="panel-glass absolute left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 rounded-full border border-edge-dim bg-inset pl-3 pr-1 py-1 shadow-lg text-xs text-fg-2 select-none">
      <span className="inline-flex text-fg-dim"><SpeakGlyph /></span>
      <button type="button" onClick={goTo} title="Go to the message" className="truncate max-w-[16rem] hover:text-fg">
        Reading “{start.length > 34 ? `${start.slice(0, 34)}…` : start}”
      </button>
      <PauseStop r={r} />
    </div>
  );
}

/** The photo: `?readAloud=…&readAloudDemo=1` starts a long reply part-way through, frozen, so the picture shows a
 *  reading in progress. Without it nothing reads until you choose Read aloud. Mounted only when the switch is on. */
export function ReadAloudDemo() {
  React.useEffect(() => {
    if (new URLSearchParams(location.search).get('readAloudDemo') !== '1') return;
    let tries = 0;
    const t = window.setInterval(() => {
      const els = [...document.querySelectorAll<HTMLElement>('[data-read-key]')].filter((e) => (e.innerText || '').length > 120);
      if (els.length === 0 && ++tries < 40) return;
      window.clearInterval(t);
      // float needs the message OFF screen, so it reads the earliest; the others read the newest.
      const el = READ_ALOUD_VARIANT === 'float' ? els[0] : els[els.length - 1];
      if (el) readAloud.start(el.dataset.readKey!, el.innerText, { progress: 0.4, frozen: true });
    }, 250);
    return () => window.clearInterval(t);
  }, []);
  return null;
}
