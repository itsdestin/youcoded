// Read aloud: the Reading chip across a reply's top outline, and the photo helper (card 267).
// The chip's look is settled with Destin (refinement only, never a redesign — see the notes by CHIP_H). It began as a practice
// preview driven by a timer; the real store (store.ts) now drives it, and the `?readAloud=1` practice switch is gone.
import React from 'react';
import { Tooltip } from '../ui';
import { readAloud } from './instance';
import { useReadAloud } from './store';
import { isWorkbenchMode } from '../../workbench-mode';

// ── the real store (card 267 task 9) ────────────────────────────────────────────────────────
// ── glyphs in the app's icon style, drawn small for the pill ──────────────────────────────────────────────────────────
const G = ({ children, size }: { children: React.ReactNode; size: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
);
const SpeakGlyph = ({ size }: { size: number }) => <G size={size}><path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></G>;
const PauseGlyph = ({ size }: { size: number }) => <G size={size}><path d="M8 5v14M16 5v14" /></G>;
const PlayGlyph = ({ size }: { size: number }) => <G size={size}><path d="M7 5v14l11-7z" /></G>;
const StopGlyph = ({ size }: { size: number }) => <G size={size}><rect x="6" y="6" width="12" height="12" rx="2" /></G>;

/** The chip's round buttons: PanelIconButton is 28px, taller than the whole chip. */
function ChipButton({ title, onClick, children, size }: { title: string; onClick: () => void; children: React.ReactNode; size: number }) {
  return (
    <Tooltip text={title}>
      <button type="button" aria-label={title} onClick={onClick} style={{ width: size, height: size }} className="inline-flex items-center justify-center rounded-full text-fg-dim hover:text-fg hover:bg-well">{children}</button>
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

// Settled with Destin, refinement by refinement (never a redesign — 2026-12-08: "i've already said it stays in the top
// right. this is refinement, not rebuilding"): the chip sits across the reply's top outline at the right; the outline
// runs through its upper third (picked "b" of three depths, 2026-12-08); and it is 20px tall with 16px buttons (picked
// "Shorter" of three heights, 2026-12-12, after "tighter pill spacing vertically").
const CHIP_H = 20;
const BTN = 16;

/** The chip, for the reply being read. Drawn BESIDE the bubble (see above), positioned over its top-right. */
export function ReadAloudChip({ bubbleKey }: { bubbleKey: string }) {
  // WHY the split: every assistant bubble draws this; the gate watches one true/false, so it redraws only when THIS bubble starts or stops being
  // read. The inner chip (which needs the playing flag) exists only for the one bubble being read.
  return useIsReading(bubbleKey) ? <ReadAloudChipBody /> : null;
}
function ReadAloudChipBody() {
  const r = useReadAloud(readAloud());
  const store = readAloud();
  return (
    <div style={{ top: `-${Math.round(CHIP_H / 3)}px`, height: `${CHIP_H}px` }} className="absolute right-10 flex items-center rounded-full border-2 border-accent bg-inset pl-2.5 pr-1 text-xs leading-none text-fg-2 select-none">
      <span className="inline-flex items-center gap-1.5 pr-1.5"><span className="inline-flex text-accent"><SpeakGlyph size={12} /></span>Reading</span>
      <ChipButton size={BTN} title={r.playing ? 'Pause' : 'Play'} onClick={() => store.toggle()}>{r.playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}</ChipButton>
      <ChipButton size={BTN} title="Stop" onClick={() => { void store.stop(); }}><StopGlyph size={12} /></ChipButton>
    </div>
  );
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  // WHY a primitive snapshot (performance rule: slice subscriptions): the store's state object is replaced on every change (download percent,
  // play/pause), but `readingKey() === bubbleKey` is a boolean, so React skips the redraw unless that answer changes.
  const store = readAloud();
  return React.useSyncExternalStore(store.subscribe, () => store.readingKey() === bubbleKey, () => false);
}

/** The photo: `?readAloud=1&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
 *  picture shows a reading in progress. Without it nothing reads until you choose Read aloud. Costs nothing
 *  without that address. */
export function ReadAloudDemo({ sessionId }: { sessionId: string }) {
  React.useEffect(() => {
    // WHY the workbench check (card 267 task 11): this is a photo helper. In the real app an address that happened to carry the switch must not start a pretend reading.
    if (!isWorkbenchMode()) return;
    const demo = new URLSearchParams(location.search).get('readAloudDemo');
    if (!demo || ['cloud', 'openrouter', 'removed', 'device', 'novoice', 'phone', 'browser', 'basic-offer'].includes(demo)) return; // these only set the settings card's state (tts-mock.ts)
    let tries = 0;
    const t = window.setInterval(() => {
      const els = [...document.querySelectorAll<HTMLElement>('[data-read-key]')].filter((e) => (e.innerText || '').length > 120);
      if (els.length === 0 && ++tries < 40) return;
      window.clearInterval(t);
      const el = els[els.length - 1];
      if (!el) return;
      // 1 = a reading part-way through, frozen; every other story runs the real store against the workbench's fake voice (tts-mock.ts).
      if (demo === '1') readAloud().showFrozen(el.dataset.readKey!, sessionId);
      // `language-offer`: the message is taken to be Spanish, so the card for another language can be drawn.
      else void readAloud().start(el.dataset.readKey!, demo === 'language-offer' ? 'He revisado tu presupuesto y encontré tres gastos que puedes recortar este mes. ¿Quieres que te prepare una lista?' : el.innerText, sessionId).then(() => { if (demo === 'downloading') void readAloud().download(); });
    }, 250);
    return () => window.clearInterval(t);
  }, [sessionId]);
  return null;
}
