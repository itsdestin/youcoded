// @vitest-environment jsdom
// Two-computer run 19, chunk B: five late messages vanished. The person pressed Enter on the device that runs a chat just as the other device pressed "Continue here"; the box cleared, the computer answered
// "Moving this chat to <device>" a moment AFTER the window had already swapped the chat's tab for a watch tab, and the put-back of the words found no box. Here the REAL send code, message box and tab-follow rules run together.
// The words must end up in the box of the tab that replaced the old one (never over a draft), in every order of "the answer arrives" against the tab swap.
// WHY this drives the REAL message box (InputBar, with its own per-tab draft store) and the REAL tab-follow rules through the event sequence the engine sends on the losing device,
// the main process sends on the losing device (helpers/tab-swap-harness.tsx).
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { TabHarness, tabs } from './helpers/tab-swap-harness';
import { sendToClaudeCode } from '../src/renderer/state/submit-outgoing';
import { writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { saveUnconfirmedSend } from '../src/renderer/state/unconfirmed-sends';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { resetChatDraftForTests, syncTabs } from '../src/renderer/state/chat-draft';
import { getChatNotice, clearChatNotice } from '../src/renderer/state/chat-notice-store';
import { raiseMovedAway, closeLeftoverTab, MOVED_NOTICE_MS } from '../src/renderer/state/hand-over-follow';
import { CHAT_MOVED_AWAY, MESSAGE_UNSURE } from '../src/renderer/utils/notice-words';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
let queueAction: ReturnType<typeof vi.fn> = vi.fn();
const boxEl = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const tab = (id: string) => act(() => { tabs.select(id); });
const type = (text: string) => fireEvent.change(boxEl(), { target: { value: text } });

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (global as any).ResizeObserver = NoopResizeObserver;
  (window as any).claude = { native: { supported: true, send: vi.fn() }, session: { sendInput: vi.fn(), queue: { action: queueAction } }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(() => { cleanup(); resetChatDraftForTests(); resetWatchStates(); queueAction = vi.fn(); for (const id of ['X', 'Y', 'W', 'L', 'Z']) clearChatNotice(id); });


/** The person presses Enter on tab `id`: the box clears at once (as the real send does), and the computer's answer to the enqueue is held until `release` is called. */
function pressEnter(id: string, words: string) {
  let release!: (reply: unknown) => void;
  queueAction = vi.fn(async (_sid: string, a: { kind: string }) => {
    if (a.kind === 'identity') return { status: 'identity', identity: { queueId: 'root', sendEpoch: 'epoch' } };
    return new Promise((res) => { release = res; });
  });
  (window as any).claude.session.queue.action = queueAction;
  fireEvent.change(boxEl(), { target: { value: '' } });
  sendToClaudeCode({ sessionId: id, provider: 'claude', ptyText: words, content: words, paths: [], dispatch: vi.fn() });
  return { answer: async (reply: unknown) => { await vi.waitFor(() => expect(release).toBeTypeOf('function')); await act(async () => { release(reply); await Promise.resolve(); }); } };
}
const GONE = { status: 'unavailable' };   // what the computer answers for a session that has already ended
const MOVING = { status: 'rejected', message: 'Moving this chat to Desktop. Try again in a moment.', retryable: true, heldFor: 'Desktop' };

describe('a message sent as the chat moves away is never lost (run 19 chunk B)', () => {
  it('the answer arrives AFTER the tab swap (the five lost messages): the words are in the new tab\'s box', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-1');
    const send = pressEnter('X', 'LATE-MSG-1');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(boxEl().value).toBe('');                       // the answer has not come yet
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-1'));
  });
  it('the answer arrives between the old tab ending and the new tab being named: still in the new tab', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-2');
    const send = pressEnter('X', 'LATE-MSG-2');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X'));
    await send.answer(MOVING);                              // nobody knows yet which tab replaces X
    act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-2'));
  });
  it('the answer arrives BEFORE the swap: the words are back in the old box and travel with it', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-3');
    const send = pressEnter('X', 'LATE-MSG-3');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-3'));
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    expect(boxEl().value).toBe('LATE-MSG-3');
  });
  it('the person is on a DIFFERENT chat when the answer comes: nothing is forced on them, and the words wait in the moved chat\'s box', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-4');
    const send = pressEnter('X', 'LATE-MSG-4');
    tab('Y');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await send.answer(MOVING);
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    expect(boxEl().value).toBe('');
    tab('W');
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-4'));
  });
  it('the computer answers "unavailable" (it cannot say whether it took the message): the outcome stays UNKNOWN, never "back in the box" (review 2)', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-6');
    const send = pressEnter('X', 'LATE-MSG-6');
    act(() => tabs.ended('X'));          // the old tab has ended (and is still listed, marked ended) while the answer was on its way
    await send.answer(GONE);
    act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(document.body.textContent).toContain(MESSAGE_UNSURE));
    expect(document.body.textContent).not.toMatch(/wasn.t sent/i);          // the host may well have recorded it
    expect(getChatNotice('W')?.key).toBe('send-unconfirmed');
  });
  it('a draft the person has since typed in the new tab is never overwritten, and the refused words are added after it (never dropped)', async () => {
    render(<TabHarness />);
    tab('X'); type('LATE-MSG-5');
    const send = pressEnter('X', 'LATE-MSG-5');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    type('NEW-DRAFT');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('NEW-DRAFT\nLATE-MSG-5'));
  });
});

// The phase table (run 19 chunk B, structural rule). ONE rule for words at every moment of a move: they are either in the box of the tab the person typed in (or its replacement), or accepted by the chat's computer exactly once.
// Never neither, never twice. The enqueue answers per phase are what the computer says at that moment; a tab swap happens at the phase named.
describe('phase table: words are in the box or accepted once, at every phase of a move', () => {
  // an enqueue the computer REFUSED is not an acceptance: only the phases whose answer is `queued` count the words as recorded
  let took = 0;
  const inBox = () => boxEl().value;
  const ACCEPT = { status: 'queued' };
  const phases: Array<{ name: string; run: (words: string) => Promise<void> }> = [
    { name: 'before the hold: the computer takes it', run: async (w) => { const s = pressEnter('X', w); took = 1; await s.answer(ACCEPT); } },
    { name: 'held: refused as moving, before any swap', run: async (w) => { const s = pressEnter('X', w); await s.answer(MOVING); } },
    { name: 'sealed: old tab gone, replacement not named, answer is moving', run: async (w) => { const s = pressEnter('X', w); act(() => tabs.ended('X')); await s.answer(MOVING); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); } },
    { name: 'session ended: answer is unavailable after the swap', run: async (w) => { const s = pressEnter('X', w); act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); await s.answer(GONE); } },
    { name: 'watch tab opened: Enter in the watch tab goes the normal route and is accepted', run: async (w) => { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); const s = pressEnter('W', w); took = 1; await s.answer(ACCEPT); } },
    { name: 'watch tab opened: Enter in the watch tab while the new holder is not ready is refused and kept', run: async (w) => { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); const s = pressEnter('W', w); await s.answer(MOVING); } },
  ];
  for (const p of phases) {
    it(p.name, async () => {
      took = 0;
      render(<TabHarness />);
      tab('X');
      const words = `PHASE ${p.name.slice(0, 12)}`;
      type(words);
      await p.run(words);
      await vi.waitFor(() => expect((inBox() === words ? 1 : 0) + took).toBe(1));   // exactly one place
    });
  }
  it('typed but not yet sent when the tab swaps (box asked for no draft): the words are still in the new tab\'s box', async () => {
    render(<TabHarness />);
    tab('X'); type('TYPED-ONLY');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(inBox()).toBe('TYPED-ONLY'));
    expect(took).toBe(0);
  });
});

describe('the "not sent, back in the box" sentence actually shows (run 19: it never appeared)', () => {
  for (const [name, hold] of [['answer before the swap', true], ['answer after the swap', false]] as const) {
    it(name, async () => {
      render(<TabHarness />);
      tab('X'); type('NOTICE-WORDS');
      const send = pressEnter('X', 'NOTICE-WORDS');
      if (!hold) { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); }
      await send.answer(MOVING);
      await vi.waitFor(() => expect(boxEl().value).toBe('NOTICE-WORDS'));
      await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    });
  }
});

describe('make before break: a message box exists at every moment of the swap (run 19: no box for ~0.1 s)', () => {
  // The window's ONLY tab is handed to another device: end (flagged as a hand-over), then the watch tab appears, then it is named. After each step a box must exist with the typed words and the same focus.
  it('the only tab: a box, its words and its focus survive every step; typing in between reaches the new tab', async () => {
    render(<TabHarness only />);
    tab('X'); type('KEEP-ME');
    boxEl().focus();
    const check = (words: string) => { const el = document.querySelector('textarea') as HTMLTextAreaElement | null; expect(el).not.toBeNull(); expect(el!.value).toBe(words); expect(document.activeElement).toBe(el); };
    check('KEEP-ME');
    act(() => tabs.ended('X'));          // step 1: the old tab ends, flagged as a hand-over
    check('KEEP-ME');
    type('KEEP-ME MORE');                                     // keystrokes in the gap are not lost
    check('KEEP-ME MORE');
    act(() => tabs.create('W', 'X'));                         // step 2: the watch tab appears, named in its creation as the old tab's replacement
    check('KEEP-ME MORE');                                     // (it is NOT selected: the old tab stays on screen until the swap)
    act(() => tabs.replaced('X', 'W'));                      // step 3: the old tab is named as replaced
    await vi.waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('KEEP-ME MORE'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(document.querySelector('textarea')).not.toBeNull();
  });
  it('without the flag (a tab closed by hand) the empty screen still shows at once', () => {
    render(<TabHarness only />);
    tab('X');
    act(() => tabs.destroyed('X'));
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('Enter on the old tab while it lingers (rig F7) and the sentence follows the tab (rig F1, F3, F6)', () => {
  it('Enter after the old tab\'s session ended and before the watch tab is named: nothing is sent, the words stay in the box and travel to the new tab with the sentence', async () => {
    render(<TabHarness only />);
    tab('X'); type('F7-WORDS');
    act(() => tabs.ended('X'));           // the session ended; the old tab lingers
    const sendInput = (window as any).claude.session.sendInput as ReturnType<typeof vi.fn>;
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });       // the box clears as a real send does
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'F7-WORDS', content: 'F7-WORDS', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('F7-WORDS'));      // back in the lingering tab's box
    expect(queueAction.mock.calls.filter((c: any[]) => c[1]?.kind === 'enqueue')).toHaveLength(0);
    expect(sendInput).not.toHaveBeenCalled();                  // no terminal write to a session that is gone
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('F7-WORDS'));      // and in the new tab's box
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));   // the sentence is on the NEW tab too
  });
  it('a refusal answered while the old tab is still on screen: its sentence is still showing after the swap', async () => {
    render(<TabHarness />);
    tab('X'); type('FOLLOW-SENTENCE');
    const send = pressEnter('X', 'FOLLOW-SENTENCE');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('FOLLOW-SENTENCE'));
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
  });
});

// Assistant ("native") chats move between devices too. Here the REAL message box sends with Enter (its native branch) and the computer's answer is held until the test releases it.
describe('phase table for assistant (native) chats: in the box with the sentence, or recorded once', () => {
  let nativeSend: ReturnType<typeof vi.fn>;
  let release!: (r: unknown) => void;
  const enter = (words: string) => {
    nativeSend = vi.fn(() => new Promise((res) => { release = res; }));
    (window as any).claude.native.send = nativeSend;
    fireEvent.change(boxEl(), { target: { value: words } });
    fireEvent.keyDown(boxEl(), { key: 'Enter' });
  };
  const answer = async (r: unknown) => { await vi.waitFor(() => expect(release).toBeTypeOf('function')); await act(async () => { release(r); await Promise.resolve(); }); };
  const NMOVING = { status: 'failed', reason: 'moving', to: 'Desktop' };
  const swap = () => { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); };
  const sentence = () => expect(document.body.textContent).toMatch(/wasn.t sent/i);
  const rows: Array<{ name: string; run: (w: string) => Promise<void>; took: boolean }> = [
    { name: 'before the hold: taken once', took: true, run: async (w) => { enter(w); await answer({ status: 'sent' }); } },
    { name: 'held: refused as moving before any swap', took: false, run: async (w) => { enter(w); await answer(NMOVING); } },
    { name: 'sealed: old tab gone, answer moving, replacement named afterwards', took: false, run: async (w) => { enter(w); act(() => tabs.ended('X')); await answer(NMOVING); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); } },
    { name: 'session ended: answer after the swap', took: false, run: async (w) => { enter(w); swap(); await answer(NMOVING); } },
    { name: 'watch tab opened: Enter there is accepted', took: true, run: async (w) => { swap(); enter(w); await answer({ status: 'sent' }); } },
    { name: 'watch tab opened: Enter there while the new holder is not ready', took: false, run: async (w) => { swap(); enter(w); await answer(NMOVING); } },
  ];
  for (const r of rows) {
    it(r.name, async () => {
      render(<TabHarness />);
      tab('X');
      const words = `NATIVE ${r.name.slice(0, 10)}`;
      await r.run(words);
      if (r.took) { expect(nativeSend).toHaveBeenCalledTimes(1); await vi.waitFor(() => expect(boxEl().value).toBe('')); }
      else { await vi.waitFor(() => expect(boxEl().value).toBe(words)); sentence(); }
    });
  }
  it('Enter on the lingering old tab after its session ended: nothing is sent, the words and the sentence reach the new tab', async () => {
    render(<TabHarness only />);
    tab('X');
    act(() => tabs.ended('X'));
    nativeSend = vi.fn(); (window as any).claude.native.send = nativeSend;
    fireEvent.change(boxEl(), { target: { value: 'NATIVE-F7' } });
    fireEvent.keyDown(boxEl(), { key: 'Enter' });
    await vi.waitFor(() => expect(boxEl().value).toBe('NATIVE-F7'));
    expect(nativeSend).not.toHaveBeenCalled();
    sentence();
    act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('NATIVE-F7'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    sentence();
  });
});

describe('the sentence shows only where it was typed (rig f46c8ffa0)', () => {
  it('a refusal for a watch tab that is not a move (the other device could not take it) still returns the words with the sentence', async () => {
    render(<TabHarness />);
    tab('X');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    applyWatchState({ sessionId: 'W', hostDevice: 'laptop', version: 'ab', state: 'live' });
    type('WATCH-REFUSED');
    const send = pressEnter('W', 'WATCH-REFUSED');
    await send.answer({ status: 'rejected', message: 'not ready', retryable: true });
    await vi.waitFor(() => expect(boxEl().value).toBe('WATCH-REFUSED'));
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
  });
  it('a message refused while the moved chat\'s program is still coming up (the chat still reads as closed) is back in the box, and nothing is drawn as sent', async () => {
    render(<TabHarness />);
    tab('X'); type('EARLY-MSG');
    const send = pressEnter('X', 'EARLY-MSG');
    await send.answer({ status: 'rejected', message: 'closed', retryable: true });
    await vi.waitFor(() => expect(boxEl().value).toBe('EARLY-MSG'));
  });
  it('the sentence of an earlier move is NOT raised again when the tab is later replaced by the other device taking the chat (the taker never sees it)', async () => {
    render(<TabHarness />);
    tab('X'); type('OLD-MOVE');
    const send = pressEnter('X', 'OLD-MOVE');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await send.answer(MOVING);                                  // answered after the swap: the sentence is on W
    await vi.waitFor(() => expect(boxEl().value).toBe('OLD-MOVE'));
    type('');                                                    // the person clears it; later the OTHER device takes the chat: W is replaced by a local tab
    act(() => tabs.ended('W')); act(() => tabs.create('L', 'W')); act(() => tabs.replaced('W', 'L'));
    expect(screen.getByTestId('sel')).toHaveTextContent('L');
    expect(document.body.textContent).not.toMatch(/wasn.t sent/i);
  });
});

// Rig K4/K5: old words were left in a saved place (a saved send, a saved draft) and came back instead of, or in front of, the words just sent. The words just sent must always win and an old copy must never come back by itself.
describe('stale saved copies (rig K4, K5): the exact words just sent are what comes back, once', () => {
  const staleSend = (sid: string) => saveUnconfirmedSend({ sessionId: sid, sendId: 'stale-send', sent: 'STALE-K4', box: 'STALE-K4', paths: [], request: { kind: 'enqueue', queueId: 'root', payload: { sendEpoch: 'epoch', sendId: 'stale-send', originalText: 'STALE-K4', attachments: [], displayContent: 'STALE-K4' } } as any });
  for (const [name, hold] of [['answer before the swap', true], ['answer after the swap', false]] as const) {
    it(`a saved send from an earlier refusal exists: ${name}`, async () => {
      staleSend('X');
      render(<TabHarness />);
      tab('X'); type('FRESH-K5');
      const send = pressEnter('X', 'FRESH-K5');
      if (!hold) { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); }
      await send.answer(MOVING);
      await vi.waitFor(() => expect(boxEl().value).toContain('FRESH-K5'));
      expect(boxEl().value.match(/FRESH-K5/g)).toHaveLength(1);       // once
      await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
      if (hold) { act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W')); }
      await vi.waitFor(() => expect(boxEl().value).toContain('FRESH-K5'));
      expect(boxEl().value).not.toContain('STALE-K4');                // the old send never came back by itself
    });
  }
  it('a stale saved draft of the OLD tab does not come back after the swap when the box was cleared', async () => {
    render(<TabHarness />);
    tab('X'); type('TYPED-THEN-CLEARED');
    type('');
    writeComposerDraft('composer:W', { text: '', attachments: [] });
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    expect(boxEl().value).toBe('');
  });
  it('typed words with nothing sent are carried exactly once to the new tab', async () => {
    render(<TabHarness only />);
    tab('X'); type('TYPED-ONCE');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('TYPED-ONCE'));
  });
});

describe('rig L11: words put back into the lingering old tab after the swap started are in the new tab', () => {
  const sentence = () => expect(document.body.textContent).toMatch(/wasn.t sent/i);
  it('Enter on the lingering tab, refused, then the replacement is named: the words (the one shared draft) are in the new tab, with the sentence', async () => {
    render(<TabHarness only />);
    tab('X'); type('L11-WORDS');
    act(() => tabs.ended('X'));       // the old tab lingers
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'L11-WORDS', content: 'L11-WORDS', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-WORDS'));
    act(() => { tabs.create('W', 'X'); }); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-WORDS'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    sentence();
  });
  it('a refusal that arrives AFTER the swap lands in the one draft and the sentence shows on the new tab (no tab guessing)', async () => {
    render(<TabHarness only />);
    tab('X'); type('L11-LATE');
    const send = pressEnter('X', 'L11-LATE');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-LATE'));
    sentence();
  });
});

describe('focus through a move (rig: "the box lost focus to BODY")', () => {
  it('a blurred box stays as the person left it through the swap (nothing steals focus), and Enter on the page body still sends (the app\'s own type-anywhere rule)', async () => {
    render(<TabHarness only />);
    tab('X'); type('BODY-ENTER');
    boxEl().blur(); expect(document.activeElement).toBe(document.body);
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    expect(document.activeElement).toBe(document.body);              // not pulled into the box by the swap
    const nativeSend = vi.fn(() => new Promise(() => {})); (window as any).claude.native.send = nativeSend;
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await vi.waitFor(() => expect(nativeSend).toHaveBeenCalledTimes(1));
  });
  it('a focused box keeps focus from the start of the move to the end of the swap (and is the same box element)', async () => {
    render(<TabHarness only />);
    tab('X'); type('FOCUSED'); const el = boxEl(); el.focus();
    for (const step of [() => tabs.ended('X'), () => tabs.create('W', 'X'), () => tabs.replaced('X', 'W')]) {
      act(step); expect(boxEl()).toBe(el); expect(document.activeElement).toBe(el);
    }
  });
});

describe('the sentence does not linger (rig L)', () => {
  it('it goes when the words are cleared from the box', async () => {
    render(<TabHarness />);
    tab('X'); type('GONE-WHEN-CLEARED');
    const send = pressEnter('X', 'GONE-WHEN-CLEARED');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    type('');
    await vi.waitFor(() => expect(document.body.textContent).not.toMatch(/wasn.t sent/i));
  });
  it('it goes with the old tab when another device later takes the chat and the tab is replaced', async () => {
    render(<TabHarness />);
    tab('X'); type('TAB-OWNER');
    const send = pressEnter('X', 'TAB-OWNER');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    type('');
    act(() => tabs.ended('W')); act(() => tabs.create('L', 'W')); act(() => tabs.replaced('W', 'L'));
    expect(document.body.textContent).not.toMatch(/wasn.t sent/i);
  });
});

describe('rig M4: the watch tab could not be opened at all (refused "gone"): no replacement is ever named, none is guessed', () => {
  it('the old tab stays, with its words, instead of an empty window; a tab created meanwhile for something else is NOT taken for its replacement', async () => {
    render(<TabHarness />);
    tab('X'); type('M4-WORDS');
    act(() => tabs.ended('X'));          // the session ended; the open will be refused, nothing names a replacement
    act(() => tabs.create('N'));                              // an unrelated tab appears meanwhile
    tab('X');
    expect(boxEl().value).toBe('M4-WORDS');                   // N's box did not take the words
    tab('N'); expect(boxEl().value).toBe('');
    expect(document.querySelector('textarea')).not.toBeNull();
  });
  it('the words of a refused Enter in that situation are in the box that stays, with the sentence', async () => {
    render(<TabHarness only />);
    tab('X'); type('M4-ENTER');
    act(() => tabs.ended('X'));
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'M4-ENTER', content: 'M4-ENTER', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('M4-ENTER'));
    expect(boxEl().value).toBe('M4-ENTER');
    expect(document.body.textContent).toMatch(/wasn.t sent/i);
  });
  it('the replacement is named later: the staying tab is replaced and its words come along', async () => {
    render(<TabHarness only />);
    tab('X'); type('M4-LATER');
    act(() => tabs.ended('X'));
    act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('M4-LATER'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
  });
  it('unrelated new tabs stay selectable while an old tab waits: a person who chose another chat is not pulled back, and a new tab is shown as usual (review 4)', () => {
    render(<TabHarness />);
    tab('X');
    act(() => tabs.ended('X'));          // X waits to be named
    act(() => tabs.create('N'));                              // unrelated tab: selected on creation as always
    expect(screen.getByTestId('sel')).toHaveTextContent('N');
    tab('Y'); expect(screen.getByTestId('sel')).toHaveTextContent('Y');
  });
  it('the old tab says it cannot send here and offers to open the chat where it runs now; the offer is the one action', () => {
    const open = vi.fn();
    raiseMovedAway('X', 'claude-code:c1', open);
    const n = getChatNotice('X')!;
    expect(n.text).toBe(CHAT_MOVED_AWAY);
    expect(n.actions).toHaveLength(1);
    n.actions![0].onClick();
    expect(open).toHaveBeenCalledWith('X', 'claude-code:c1');
    raiseMovedAway('Z', undefined, open);                      // chat not known: the sentence alone, no button that cannot work
    expect(getChatNotice('Z')!.actions).toBeUndefined();
    expect(MOVED_NOTICE_MS).toBeGreaterThan(0);
  });
});

describe('closing a leftover old tab (review 5)', () => {
  it('a tab the engine ended is closed WITHOUT telling the person\'s other devices, and removed here', () => {
    const destroy = vi.fn(); const removeLocally = vi.fn();
    render(<TabHarness only />);
    tab('X');
    act(() => tabs.ended('X'));          // the engine ended it
    expect(closeLeftoverTab('X', { destroy, removeLocally })).toBe(true);
    expect(destroy).toHaveBeenCalledWith('X');                 // one argument: never { userClose: true }
    expect(removeLocally).toHaveBeenCalledWith('X');
  });
  it('a live tab is not handled here (its X is the person closing the chat, as before)', () => {
    const destroy = vi.fn(); const removeLocally = vi.fn();
    expect(closeLeftoverTab('LIVE', { destroy, removeLocally })).toBe(false);
    expect(destroy).not.toHaveBeenCalled(); expect(removeLocally).not.toHaveBeenCalled();
  });
});

describe('rig N7: words typed as the tab swap happens are not lost, and deleted words stay deleted', () => {
  it('typing lands in the same instant the replacement is named: the words are in the new tab, once', async () => {
    render(<TabHarness only />);
    tab('X'); type('BASE');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X'));
    act(() => { tabs.replaced('X', 'W'); fireEvent.change(boxEl(), { target: { value: 'BASE plus more' } }); });
    await vi.waitFor(() => expect(boxEl().value).toBe('BASE plus more'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
  });
  it('the box was empty at the swap and the person types in the same instant: the new words arrive', async () => {
    render(<TabHarness only />);
    tab('X');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X'));
    act(() => { tabs.replaced('X', 'W'); fireEvent.change(boxEl(), { target: { value: 'ONLY-NEW' } }); });
    await vi.waitFor(() => expect(boxEl().value).toBe('ONLY-NEW'));
  });
  it('words DELETED while the swap happens stay deleted (the old "longer text wins" merge brought them back)', async () => {
    render(<TabHarness only />);
    tab('X'); type('A LONG DRAFT THE PERSON THEN DELETES');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X'));
    act(() => { type('A'); tabs.replaced('X', 'W'); });         // deleted down to one letter as the replacement is named
    await vi.waitFor(() => expect(screen.getByTestId('sel')).toHaveTextContent('W'));
    expect(boxEl().value).toBe('A');
    act(() => { type(''); });
    expect(boxEl().value).toBe('');
  });
});

describe('words are never shown in another chat (review: no wrong-chat carry)', () => {
  it('the old tab\'s words go only to the tab the main process NAMED; an unrelated tab opened in between gets nothing', async () => {
    render(<TabHarness />);
    tab('X'); type('ONLY-FOR-THE-MOVED-CHAT');
    act(() => tabs.ended('X'));
    act(() => tabs.create('N'));                                // unrelated, not named
    act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    tab('N'); expect(boxEl().value).toBe('');
    tab('W'); expect(boxEl().value).toBe('ONLY-FOR-THE-MOVED-CHAT');
  });
  it('a refusal for the old tab, answered while the person is on ANOTHER chat, waits in the moved chat\'s draft and not in the chat on screen', async () => {
    render(<TabHarness />);
    tab('X'); type('NOT-FOR-Y');
    const send = pressEnter('X', 'NOT-FOR-Y');
    tab('Y');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));
    await send.answer(MOVING);
    expect(screen.getByTestId('sel')).toHaveTextContent('Y'); expect(boxEl().value).toBe('');
    tab('W'); await vi.waitFor(() => expect(boxEl().value).toBe('NOT-FOR-Y'));
  });
});

describe('a tab that is added again is never refused (review 6)', () => {
  it('an "ended" mark left on an id is cleared when the id is ADDED to the tab list by any path (hydrate, adopt, restore, remote open: none runs the sessionCreated handler)', async () => {
    const { noteEnded, isGone } = await import('../src/renderer/state/chat-draft');
    noteEnded('Q'); expect(isGone('Q')).toBe(true);
    syncTabs(['A']); syncTabs(['A', 'Q']);                     // Q appears in the list
    expect(isGone('Q')).toBe(false);
  });
  it('and a single-device resume under that id is then NOT refused: the send reaches the queue', async () => {
    const { noteEnded } = await import('../src/renderer/state/chat-draft');
    noteEnded('Q'); syncTabs([]); syncTabs(['Q']);
    queueAction = vi.fn(async (_s: string, a: { kind: string }) => (a.kind === 'identity' ? { status: 'identity', identity: { queueId: 'root', sendEpoch: 'epoch' } } : { status: 'queued' }));
    (window as any).claude.session.queue.action = queueAction;
    sendToClaudeCode({ sessionId: 'Q', provider: 'claude', ptyText: 'BACK', content: 'BACK', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(queueAction.mock.calls.some((c: any[]) => c[1]?.kind === 'enqueue')).toBe(true));
  });
  it('a tab that stays listed while ended is still refused (the mark is only for tabs the engine ended)', async () => {
    const { noteEnded, isGone } = await import('../src/renderer/state/chat-draft');
    syncTabs(['Z']); noteEnded('Z'); syncTabs(['Z']);
    expect(isGone('Z')).toBe(true);
  });
});

describe('a late refusal after a SECOND move (chained A to B to A) still lands in the one draft (review 1)', () => {
  it('a send in the watch tab W, refused as moving after W was replaced by the local tab L: the words are in L\'s box and the sentence is on L', async () => {
    render(<TabHarness only />);
    tab('X');
    act(() => tabs.ended('X')); act(() => tabs.create('W', 'X')); act(() => tabs.replaced('X', 'W'));   // first move: X -> W
    await vi.waitFor(() => expect(screen.getByTestId('sel')).toHaveTextContent('W'));
    type('CHAINED');
    const send = pressEnter('W', 'CHAINED');
    act(() => tabs.ended('W')); act(() => tabs.create('L', 'W')); act(() => tabs.replaced('W', 'L'));   // second move: the chat comes back, W -> L
    await vi.waitFor(() => expect(screen.getByTestId('sel')).toHaveTextContent('L'));
    await send.answer(MOVING);                                                              // W is gone; its answer comes late
    await vi.waitFor(() => expect(boxEl().value).toBe('CHAINED'));
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    expect(getChatNotice('L')?.key).toBe('send-restored');
  });
  it('the key of a removed tab is remembered, and its sentence is raised on the tab that shows the draft now', async () => {
    const { shareDraft, draftKeyOf, tabShowing } = await import('../src/renderer/state/chat-draft');
    syncTabs(['T1']); shareDraft('T1', 'W1'); syncTabs(['T1', 'W1']); shareDraft('W1', 'X'); syncTabs(['X']);
    expect(draftKeyOf('W1')).toBe('T1'); expect(draftKeyOf('X')).toBe('T1'); expect(tabShowing('W1')).toBe('X');
  });
});

describe('a leftover tab closed with words in it keeps them for the chat\'s next tab (review 2)', () => {
  it('the next tab for the same chat (Open chat, or a late open) shows the words', async () => {
    const { claimDraftForChat } = await import('../src/renderer/state/chat-draft');
    render(<TabHarness only />);
    tab('X'); type('KEEP-AFTER-CLOSE');
    act(() => tabs.ended('X'));          // ended, never replaced
    act(() => { closeLeftoverTab('X', { destroy: vi.fn(), removeLocally: () => tabs.destroyed('X'), chat: 'claude-code:c1' }); });
    expect(document.querySelector('textarea')).toBeNull();
    act(() => { tabs.create('N'); claimDraftForChat('claude-code:c1', 'N'); });         // the chat's next tab
    await vi.waitFor(() => expect(boxEl().value).toBe('KEEP-AFTER-CLOSE'));
  });
  it('another chat\'s tab never claims it', async () => {
    const { claimDraftForChat, draftKeyOf } = await import('../src/renderer/state/chat-draft');
    closeLeftoverTab('Q', { destroy: vi.fn(), removeLocally: vi.fn(), chat: 'c-1' });   // not ended: nothing kept
    const { noteEnded } = await import('../src/renderer/state/chat-draft');
    noteEnded('Q'); closeLeftoverTab('Q', { destroy: vi.fn(), removeLocally: vi.fn(), chat: 'c-1' });
    claimDraftForChat('c-2', 'Other'); expect(draftKeyOf('Other')).toBe('Other');
    claimDraftForChat('c-1', 'Mine'); expect(draftKeyOf('Mine')).toBe('Q');
  });
});
