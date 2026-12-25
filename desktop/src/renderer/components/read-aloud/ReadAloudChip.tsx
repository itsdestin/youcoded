// Read aloud: the Reading chip across a reply's top outline, and the photo helper.
// The chip's look is settled: refine only, never redesign.
import React from 'react';
import { Tooltip } from '../ui';
import { readAloud } from './instance';
import { useReadAloud } from './store';
import { isWorkbenchMode } from '../../workbench-mode';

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

// The chip sits ACROSS the reply's top outline at the right, in the reply's own surface; the outline runs
// through its upper third; 20px tall with 16px buttons.
// Drawn BESIDE the bubble (AssistantTurnBubble's ReadAloudShellOn), not inside it: wallpaper themes strip
// blur from .bg-inset inside a reply, so a chip inside would show the wallpaper sharp while the reply blurs it.
const CHIP_H = 20;
const BTN = 16;

/** The chip, for the reply being read. Drawn BESIDE the bubble (see above), positioned over its top-right. */
export function ReadAloudChip({ bubbleKey }: { bubbleKey: string }) {
  // Every assistant bubble draws this: the gate watches one boolean, so only the bubble being read redraws.
  return useIsReading(bubbleKey) ? <ReadAloudChipBody /> : null;
}
function ReadAloudChipBody() {
  const r = useReadAloud(readAloud());
  const store = readAloud();
  return (
    // A track the height of the reply, so the chip can stay at the top of the chat while a long reply scrolls:
    // at the reply's own top edge its Pause and Stop left the screen.
    <div style={{ top: `-${Math.round(CHIP_H / 3)}px` }} className="absolute bottom-0 right-10 pointer-events-none">
      <div data-reading-chip style={{ height: `${CHIP_H}px` }} className="sticky top-1 pointer-events-auto flex items-center rounded-full border-2 border-accent bg-inset pl-2.5 pr-1 text-xs leading-none text-fg-2 select-none">
        <span className="inline-flex items-center gap-1.5 pr-1.5"><span className="inline-flex text-accent"><SpeakGlyph size={12} /></span>Reading</span>
        <ChipButton size={BTN} title={r.playing ? 'Pause' : 'Play'} onClick={() => store.toggle()}>{r.playing ? <PauseGlyph size={12} /> : <PlayGlyph size={12} />}</ChipButton>
        <ChipButton size={BTN} title="Stop" onClick={() => { void store.stop(); }}><StopGlyph size={12} /></ChipButton>
      </div>
    </div>
  );
}

/** True while this bubble is being read — the bubble rings itself in the accent colour. */
export function useIsReading(bubbleKey: string): boolean {
  // A primitive snapshot (slice subscriptions): the state object is replaced on every change.
  const store = readAloud();
  return React.useSyncExternalStore(store.subscribe, () => store.readingKey() === bubbleKey, () => false);
}

/** The photo: `?readAloud=1&readAloudDemo=1` starts the newest long reply part-way through, frozen, so the
 *  picture shows a reading in progress. Without it nothing reads until you choose Read aloud. Costs nothing
 *  without that address. */
export function ReadAloudDemo({ sessionId }: { sessionId: string }) {
  React.useEffect(() => {
    // Workbench only: in the real app an address carrying the switch must not start a pretend reading.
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
