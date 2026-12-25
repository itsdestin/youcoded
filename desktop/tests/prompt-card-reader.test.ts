// Pins PromptCardReader's show/dismiss/replace/reissue decisions (shared by main's session-screens and Android's renderer) so both hosts stay in step.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PromptCardReader } from '../src/shared/prompt-card-reader';
import { PROMPT_DEBOUNCE_MS, DISMISS_DEBOUNCE_MS, REISSUE_MS, POST_PERMISSION_COOLDOWN_MS } from '../src/shared/prompt-card-rules';

const RESUME = `Resume Session

1: as is
  ❯ 2: from summary

press enter to confirm`;
// Unnumbered: answered by moving Claude Code's own cursor, so its buttons carry a verified `pick`.
const UNNUMBERED = ` Choose the text style that looks best with your terminal\n\n ❯ Dark mode\n   Light mode\n   Auto (match terminal)\n\n Enter to select · ↑/↓ to navigate · Esc to cancel`;
const THEME = `Choose a Theme

 ❯ 1. Dark
   2. Light

press enter to confirm`;
const UNKNOWN_QUOTED = `Pick a flavor

 ❯ 1. Vanilla
   2. Chocolate
${'─'.repeat(40)}
❯ 
${'─'.repeat(40)}`;

function setup(over: Partial<{ asking: boolean; started: boolean; permissionCard: boolean }> = {}) {
  let t = 1000;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const st = {
    screen: RESUME as string | null,
    need: { asking: false, started: false, permissionCard: false, ...over } as any,
    cleared: 0,
    answered: new Set<string>(),
  };
  const deps = {
    readScreen: () => st.screen,
    need: () => st.need,
    askClearedAt: () => st.cleared,
    isAnswered: (id: string) => st.answered.has(id),
    show: vi.fn(),
    dismiss: vi.fn(),
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (h: unknown) => { timers.delete(h as number); },
  };
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); t = due[1].at; due[1].fn();
    }
    t = end;
  };
  return { r: new PromptCardReader(deps), deps, st, advance, timers };
}

describe('PromptCardReader', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => { h = setup(); });

  it('shows a known setup card only after the debounce', () => {
    h.r.scan();
    expect(h.deps.show).not.toHaveBeenCalled();
    h.advance(PROMPT_DEBOUNCE_MS - 1);
    expect(h.deps.show).not.toHaveBeenCalled();
    h.advance(1);
    expect(h.deps.show).toHaveBeenCalledTimes(1);
    const card = h.deps.show.mock.calls[0][0];
    expect(card.title).toBe('Resume Session');
    expect(card.promptId).toBeTruthy();
    expect(h.r.shownCardId).toBe(card.promptId);
    expect(h.r.shownNavigatedCard).toBe(card.buttons.some((b: any) => b.pick));
  });

  it('does nothing when need() is null or the screen is empty', () => {
    h.st.need = null; h.r.scan();
    h.st.need = { asking: false, started: false, permissionCard: false };
    h.st.screen = ''; h.r.scan();
    h.st.screen = null; h.r.scan();
    expect(h.timers.size).toBe(0);
    expect(h.r.busy).toBe(false);
  });

  it('stays silent while a live permission ask owns the menu', () => {
    h.st.need.asking = true;
    h.r.scan();
    expect(h.timers.size).toBe(0);
  });

  it('ignores the menu during the post-permission cooldown', () => {
    h.st.cleared = 1000 - 10;
    h.r.scan();
    expect(h.timers.size).toBe(0);
    h.advance(POST_PERMISSION_COOLDOWN_MS);
    h.r.scan();
    expect(h.timers.size).toBe(1);
  });

  it('does not show if an ask starts during the debounce', () => {
    h.r.scan();
    h.st.need.asking = true;
    h.advance(PROMPT_DEBOUNCE_MS);
    expect(h.deps.show).not.toHaveBeenCalled();
  });

  it('does not show if the menu vanished before the debounce fired', () => {
    h.r.scan();
    h.st.screen = 'plain text, no menu';
    h.advance(PROMPT_DEBOUNCE_MS);
    expect(h.deps.show).not.toHaveBeenCalled();
  });

  it('skips a menu that is not a known setup prompt (quoted list under the message box)', () => {
    h.st.need.started = true;
    h.st.screen = UNKNOWN_QUOTED;
    h.r.scan();
    h.advance(5000);
    expect(h.deps.show).not.toHaveBeenCalled();
  });

  it('does not duplicate a card on repeated scans of the same menu', () => {
    h.r.scan(); h.r.scan();
    h.advance(PROMPT_DEBOUNCE_MS);
    h.r.scan();
    h.advance(5000);
    expect(h.deps.show).toHaveBeenCalledTimes(1);
  });

  it('dismisses a shown card after the menu leaves, debounced; a redraw in between cancels it', () => {
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    const id = h.deps.show.mock.calls[0][0].promptId;
    h.st.screen = 'blank';
    h.r.scan();
    h.advance(DISMISS_DEBOUNCE_MS - 1);
    expect(h.deps.dismiss).not.toHaveBeenCalled();
    h.st.screen = RESUME; h.r.scan(); // redraw
    h.advance(5000);
    expect(h.deps.dismiss).not.toHaveBeenCalled();
    h.st.screen = 'blank'; h.r.scan();
    h.advance(DISMISS_DEBOUNCE_MS);
    expect(h.deps.dismiss).toHaveBeenCalledWith(id);
    expect(h.r.shownCardId).toBeNull();
    expect(h.r.busy).toBe(false);
  });

  it('retires the old card when a different menu replaces it, even an unrecognised one', () => {
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    const id = h.deps.show.mock.calls[0][0].promptId;
    h.st.screen = 'Pick a flavor\n\n ❯ 1. Vanilla\n   2. Chocolate\n   3. Mint\n\nEnter to confirm · Esc to cancel'; h.st.need.started = true;
    h.r.scan();
    expect(h.deps.dismiss).toHaveBeenCalledWith(id);
    expect(h.r.shownCardId).toBeNull();
  });

  it('a different known menu gets its own card after retiring the first', () => {
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    h.st.screen = THEME; h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    expect(h.deps.show).toHaveBeenCalledTimes(2);
    expect(h.deps.show.mock.calls[1][0].title).toBe('Choose a Theme');
    expect(h.deps.dismiss).toHaveBeenCalledTimes(1);
  });

  it('dispose cancels pending work and forgets state', () => {
    h.r.scan();
    expect(h.r.busy).toBe(true);
    h.r.dispose();
    expect(h.timers.size).toBe(0);
    expect(h.r.busy).toBe(false);
    h.advance(5000);
    expect(h.deps.show).not.toHaveBeenCalled();
  });

  it('reissues a fresh "~1" card when an answered navigated card\'s dialog is still up', () => {
    h.st.screen = UNNUMBERED;
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    const first = h.deps.show.mock.calls[0][0];
    expect(h.r.shownNavigatedCard).toBe(true); // reissue only applies to verified-pick cards
    h.st.answered.add(first.promptId);
    h.r.scan(); // same menu still on screen
    h.advance(REISSUE_MS);
    expect(h.deps.dismiss).toHaveBeenCalledWith(first.promptId);
    h.advance(PROMPT_DEBOUNCE_MS);
    expect(h.deps.show).toHaveBeenCalledTimes(2);
    expect(h.deps.show.mock.calls[1][0].promptId).toBe(`${first.promptId}~1`);
    // at most once per dialog
    h.st.answered.add(`${first.promptId}~1`);
    h.r.scan(); h.advance(REISSUE_MS * 3);
    expect(h.deps.show).toHaveBeenCalledTimes(2);
  });

  it('never reissues a digit-answered card (no verified navigation)', () => {
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    expect(h.r.shownNavigatedCard).toBe(false);
    h.st.answered.add(h.deps.show.mock.calls[0][0].promptId);
    h.r.scan(); h.advance(REISSUE_MS * 3);
    expect(h.deps.show).toHaveBeenCalledTimes(1);
  });

  it('never reissues an unanswered card', () => {
    h.r.scan(); h.advance(PROMPT_DEBOUNCE_MS);
    h.r.scan(); h.advance(REISSUE_MS * 3);
    expect(h.deps.show).toHaveBeenCalledTimes(1);
  });
});

it('a question caught half redrawn when its card was due still gets the card, though nothing more is drawn', () => {
  const { r, deps, st, advance } = setup();
  r.scan();
  st.screen = 'half a redraw';
  advance(PROMPT_DEBOUNCE_MS);
  expect(deps.show).not.toHaveBeenCalled();
  st.screen = RESUME;
  advance(DISMISS_DEBOUNCE_MS + PROMPT_DEBOUNCE_MS);
  expect(deps.show).toHaveBeenCalledTimes(1);
});
