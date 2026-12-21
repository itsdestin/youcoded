// @vitest-environment jsdom
// Two-computer run 19, chunk B: five late messages vanished. The person pressed Enter on the device that runs a chat just as the other device pressed "Continue here"; the box cleared, the computer answered
// "Moving this chat to <device>" a moment AFTER the window had already swapped the chat's tab for a watch tab, and the put-back of the words found no box. Here the REAL send code, message box and tab-follow rules run together.
// The words must end up in the box of the tab that replaced the old one (never over a draft), in every order of "the answer arrives" against the tab swap.
// WHY this drives the REAL message box (InputBar, with its own per-tab draft store) and the REAL tab-follow rules through the event sequence the engine sends on the losing device,
// taken from the run logs: the old tab ends -> `session:destroyed [old, 0]`; the new watch tab is created (and the window selects it); then `session:destroyed [old, 0, new]`. A harness holds the tab list and the selected tab as App does.
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../src/renderer/components/InputBar';
import { createHandOverFollow, lingersAtHandOver, type HandOverFollow } from '../src/renderer/state/hand-over-follow';
import { sendToClaudeCode } from '../src/renderer/state/submit-outgoing';
import { writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { savePendingQueueSend } from '../src/renderer/state/pending-queue-send';
import { resetStrandedForTests } from '../src/renderer/state/stranded-text';
import { chooseAfterDestroyedHere } from '../src/renderer/state/swap-tab';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
let queueAction: ReturnType<typeof vi.fn> = vi.fn();
let api: { expire(id: string): void; create(id: string): void; destroyed(id: string, focus?: string, handingOver?: boolean): void; select(id: string): void; selected(): string | null } | null = null;

/** The window's side of the three events, written the way App.tsx wires them (selection on create; the destroyed handler). */
function Harness({ follow, only }: { follow: HandOverFollow; only?: boolean }) {
  const box = useRef<InputBarHandle>(null);
  const [ids, setIds] = useState<string[]>(only ? ['X'] : ['X', 'Y']);
  const [sel, setSel] = useState<string | null>('Y');
  const selRef = useRef<string | null>('Y'); selRef.current = sel;
  const idsRef = useRef<string[]>(ids); idsRef.current = ids;
  const waitRef = useRef<string | null>(null);
  api = {
    // a new session is selected when it is created (App.selectCreatedSession)
    create: useCallback((id: string) => { const show = follow.created(id, selRef.current); setIds((p) => [...p, id]); if (show) setSel(id); }, [follow]),
    destroyed: useCallback((id: string, focus?: string, handingOver?: boolean) => {
      // the window's own make-before-break (App.tsx): the first half of a hand-over leaves the old tab on screen
      if (lingersAtHandOver({ handingOver, replacedBy: focus ?? null, remote: false, known: idsRef.current.includes(id) })) { follow.destroyed({ id, focusId: null, selected: selRef.current, existingIds: idsRef.current, box: box.current, handingOver: true }); return; }
      const out = follow.destroyed({ id, focusId: focus ?? null, selected: selRef.current, existingIds: idsRef.current, box: box.current });
      if (out.select) setSel(out.select); else if (out.wait) waitRef.current = out.wait;
      setIds((p) => p.filter((x) => x !== id));
      setSel((cur) => chooseAfterDestroyedHere({ destroyedId: id, currentId: cur, remainingIds: idsRef.current.filter((x) => x !== id), focusSessionId: focus ?? null }));
    }, [follow]),
    // the window's linger timer running out with nobody having named the replacement (App.tsx): the tab made while the old one was kept is taken to be it
    expire: (id: string) => { const g = follow.expired(id); if (!g && (box.current?.readDraft(id) ?? '').trim() !== '') return; api!.destroyed(id, g ?? undefined); },
    select: (id: string) => setSel(id),
    selected: () => selRef.current,
  };
  // like App.tsx: with no tab at all the chat area, message box included, is replaced by the empty screen
  return <ChatProvider><SkillProvider><span data-testid="sel">{sel}</span>{ids.length > 0 && sel ? <InputBar ref={box} sessionId={sel} provider="native" /> : <p>No active session</p>}</SkillProvider></ChatProvider>;
}

const boxEl = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const tab = (id: string) => act(() => { api!.select(id); });
const type = (text: string) => fireEvent.change(boxEl(), { target: { value: text } });

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (global as any).ResizeObserver = NoopResizeObserver;
  (window as any).claude = { native: { supported: true, send: vi.fn() }, session: { sendInput: vi.fn(), queue: { action: queueAction } }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(() => { cleanup(); api = null; resetStrandedForTests(); queueAction = vi.fn(); });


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
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-1');
    const send = pressEnter('X', 'LATE-MSG-1');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(boxEl().value).toBe('');                       // the answer has not come yet
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-1'));
  });
  it('the answer arrives between the old tab ending and the new tab being named: still in the new tab', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-2');
    const send = pressEnter('X', 'LATE-MSG-2');
    act(() => api!.destroyed('X')); act(() => api!.create('W'));
    await send.answer(MOVING);                              // nobody knows yet which tab replaces X
    act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-2'));
  });
  it('the answer arrives BEFORE the swap: the words are back in the old box and travel with it', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-3');
    const send = pressEnter('X', 'LATE-MSG-3');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-3'));
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    expect(boxEl().value).toBe('LATE-MSG-3');
  });
  it('the person is on a DIFFERENT chat when the answer comes: nothing is forced on them, and the words wait in the moved chat\'s box', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-4');
    const send = pressEnter('X', 'LATE-MSG-4');
    tab('Y');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await send.answer(MOVING);
    expect(screen.getByTestId('sel')).toHaveTextContent('Y');
    expect(boxEl().value).toBe('');
    tab('W');
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-4'));
  });
  it('the session had ALREADY ended on the computer (no hold any more): the answer is "unavailable", and the words are still in the new tab\'s box', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-6');
    const send = pressEnter('X', 'LATE-MSG-6');
    act(() => api!.destroyed('X'));                           // the old tab has ended, the replacement is not named yet
    await send.answer(GONE);
    act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('LATE-MSG-6'));
  });
  it('a draft the person has since typed in the new tab is never overwritten, and the refused words are added after it (never dropped)', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('LATE-MSG-5');
    const send = pressEnter('X', 'LATE-MSG-5');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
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
    { name: 'sealed: old tab gone, replacement not named, answer is moving', run: async (w) => { const s = pressEnter('X', w); act(() => api!.destroyed('X')); await s.answer(MOVING); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); } },
    { name: 'session ended: answer is unavailable after the swap', run: async (w) => { const s = pressEnter('X', w); act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); await s.answer(GONE); } },
    { name: 'watch tab opened: Enter in the watch tab goes the normal route and is accepted', run: async (w) => { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); const s = pressEnter('W', w); took = 1; await s.answer(ACCEPT); } },
    { name: 'watch tab opened: Enter in the watch tab while the new holder is not ready is refused and kept', run: async (w) => { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); const s = pressEnter('W', w); await s.answer(MOVING); } },
  ];
  for (const p of phases) {
    it(p.name, async () => {
      took = 0;
      render(<Harness follow={createHandOverFollow()} />);
      tab('X');
      const words = `PHASE ${p.name.slice(0, 12)}`;
      type(words);
      await p.run(words);
      await vi.waitFor(() => expect((inBox() === words ? 1 : 0) + took).toBe(1));   // exactly one place
    });
  }
  it('typed but not yet sent when the tab swaps (box asked for no draft): the words are still in the new tab\'s box', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('TYPED-ONLY');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(inBox()).toBe('TYPED-ONLY'));
    expect(took).toBe(0);
  });
});

describe('the "not sent, back in the box" sentence actually shows (run 19: it never appeared)', () => {
  for (const [name, hold] of [['answer before the swap', true], ['answer after the swap', false]] as const) {
    it(name, async () => {
      render(<Harness follow={createHandOverFollow()} />);
      tab('X'); type('NOTICE-WORDS');
      const send = pressEnter('X', 'NOTICE-WORDS');
      if (!hold) { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); }
      await send.answer(MOVING);
      await vi.waitFor(() => expect(boxEl().value).toBe('NOTICE-WORDS'));
      await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    });
  }
});

describe('make before break: a message box exists at every moment of the swap (run 19: no box for ~0.1 s)', () => {
  // The window's ONLY tab is handed to another device: end (flagged as a hand-over), then the watch tab appears, then it is named. After each step a box must exist with the typed words and the same focus.
  it('the only tab: a box, its words and its focus survive every step; typing in between reaches the new tab', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('KEEP-ME');
    boxEl().focus();
    const check = (words: string) => { const el = document.querySelector('textarea') as HTMLTextAreaElement | null; expect(el).not.toBeNull(); expect(el!.value).toBe(words); expect(document.activeElement).toBe(el); };
    check('KEEP-ME');
    act(() => api!.destroyed('X', undefined, true));          // step 1: the old tab ends, flagged as a hand-over
    check('KEEP-ME');
    type('KEEP-ME MORE');                                     // keystrokes in the gap are not lost
    check('KEEP-ME MORE');
    act(() => api!.create('W'));                              // step 2: the watch tab appears
    check('KEEP-ME MORE');
    act(() => api!.destroyed('X', 'W'));                      // step 3: the old tab is named as replaced
    await vi.waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('KEEP-ME MORE'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    expect(document.querySelector('textarea')).not.toBeNull();
  });
  it('without the flag (a tab closed by hand) the empty screen still shows at once', () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X');
    act(() => api!.destroyed('X'));
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('Enter on the old tab while it lingers (rig F7) and the sentence follows the tab (rig F1, F3, F6)', () => {
  it('Enter after the old tab\'s session ended and before the watch tab is named: nothing is sent, the words stay in the box and travel to the new tab with the sentence', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('F7-WORDS');
    act(() => api!.destroyed('X', undefined, true));           // the session ended; the old tab lingers
    const sendInput = (window as any).claude.session.sendInput as ReturnType<typeof vi.fn>;
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });       // the box clears as a real send does
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'F7-WORDS', content: 'F7-WORDS', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('F7-WORDS'));      // back in the lingering tab's box
    expect(queueAction.mock.calls.filter((c: any[]) => c[1]?.kind === 'enqueue')).toHaveLength(0);
    expect(sendInput).not.toHaveBeenCalled();                  // no terminal write to a session that is gone
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('F7-WORDS'));      // and in the new tab's box
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));   // the sentence is on the NEW tab too
  });
  it('a refusal answered while the old tab is still on screen: its sentence is still showing after the swap', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('FOLLOW-SENTENCE');
    const send = pressEnter('X', 'FOLLOW-SENTENCE');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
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
  const swap = () => { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); };
  const sentence = () => expect(document.body.textContent).toMatch(/wasn.t sent/i);
  const rows: Array<{ name: string; run: (w: string) => Promise<void>; took: boolean }> = [
    { name: 'before the hold: taken once', took: true, run: async (w) => { enter(w); await answer({ status: 'sent' }); } },
    { name: 'held: refused as moving before any swap', took: false, run: async (w) => { enter(w); await answer(NMOVING); } },
    { name: 'sealed: old tab gone, answer moving, replacement named afterwards', took: false, run: async (w) => { enter(w); act(() => api!.destroyed('X')); await answer(NMOVING); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); } },
    { name: 'session ended: answer after the swap', took: false, run: async (w) => { enter(w); swap(); await answer(NMOVING); } },
    { name: 'watch tab opened: Enter there is accepted', took: true, run: async (w) => { swap(); enter(w); await answer({ status: 'sent' }); } },
    { name: 'watch tab opened: Enter there while the new holder is not ready', took: false, run: async (w) => { swap(); enter(w); await answer(NMOVING); } },
  ];
  for (const r of rows) {
    it(r.name, async () => {
      render(<Harness follow={createHandOverFollow()} />);
      tab('X');
      const words = `NATIVE ${r.name.slice(0, 10)}`;
      await r.run(words);
      if (r.took) { expect(nativeSend).toHaveBeenCalledTimes(1); await vi.waitFor(() => expect(boxEl().value).toBe('')); }
      else { await vi.waitFor(() => expect(boxEl().value).toBe(words)); sentence(); }
    });
  }
  it('Enter on the lingering old tab after its session ended: nothing is sent, the words and the sentence reach the new tab', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X');
    act(() => api!.destroyed('X', undefined, true));
    nativeSend = vi.fn(); (window as any).claude.native.send = nativeSend;
    fireEvent.change(boxEl(), { target: { value: 'NATIVE-F7' } });
    fireEvent.keyDown(boxEl(), { key: 'Enter' });
    await vi.waitFor(() => expect(boxEl().value).toBe('NATIVE-F7'));
    expect(nativeSend).not.toHaveBeenCalled();
    sentence();
    act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('NATIVE-F7'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    sentence();
  });
});

describe('the sentence shows only where it was typed (rig f46c8ffa0)', () => {
  it('a refusal for a watch tab that is not a move (the other device could not take it) still returns the words with the sentence', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    type('WATCH-REFUSED');
    const send = pressEnter('W', 'WATCH-REFUSED');
    await send.answer({ status: 'rejected', message: 'not ready', retryable: true });
    await vi.waitFor(() => expect(boxEl().value).toBe('WATCH-REFUSED'));
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
  });
  it('the sentence of an earlier move is NOT raised again when the tab is later replaced by the other device taking the chat (the taker never sees it)', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('OLD-MOVE');
    const send = pressEnter('X', 'OLD-MOVE');
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await send.answer(MOVING);                                  // answered after the swap: the sentence is on W
    await vi.waitFor(() => expect(boxEl().value).toBe('OLD-MOVE'));
    type('');                                                    // the person clears it; later the OTHER device takes the chat: W is replaced by a local tab
    act(() => api!.destroyed('W')); act(() => api!.create('L')); act(() => api!.destroyed('W', 'L'));
    expect(screen.getByTestId('sel')).toHaveTextContent('L');
    expect(document.body.textContent).not.toMatch(/wasn.t sent/i);
  });
});

// Rig K4/K5: old words were left in a saved place (a saved send, a saved draft) and came back instead of, or in front of, the words just sent. The words just sent must always win and an old copy must never come back by itself.
describe('stale saved copies (rig K4, K5): the exact words just sent are what comes back, once', () => {
  const staleSend = (sid: string) => savePendingQueueSend(sid, { kind: 'enqueue', queueId: 'root', payload: { sendEpoch: 'epoch', sendId: 'stale-send', originalText: 'STALE-K4', attachments: [], displayContent: 'STALE-K4' } } as any);
  for (const [name, hold] of [['answer before the swap', true], ['answer after the swap', false]] as const) {
    it(`a saved send from an earlier refusal exists: ${name}`, async () => {
      staleSend('X');
      render(<Harness follow={createHandOverFollow()} />);
      tab('X'); type('FRESH-K5');
      const send = pressEnter('X', 'FRESH-K5');
      if (!hold) { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); }
      await send.answer(MOVING);
      await vi.waitFor(() => expect(boxEl().value).toContain('FRESH-K5'));
      expect(boxEl().value.match(/FRESH-K5/g)).toHaveLength(1);       // once
      await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
      if (hold) { act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W')); }
      await vi.waitFor(() => expect(boxEl().value).toContain('FRESH-K5'));
      expect(boxEl().value).not.toContain('STALE-K4');                // the old send never came back by itself
    });
  }
  it('the box already holds other words when the refusal arrives: the sent words are added, not dropped', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('FRESH-K5');
    const send = pressEnter('X', 'FRESH-K5');
    type('OTHER-WORDS');
    await send.answer({ status: 'rejected', message: 'no', retryable: false });   // a refusal that is not a move
    await vi.waitFor(() => expect(boxEl().value).toBe('OTHER-WORDS\nFRESH-K5'));
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
  });
  it('a stale saved draft of the OLD tab does not come back after the swap when the box was cleared', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('TYPED-THEN-CLEARED');
    type('');
    writeComposerDraft('composer:W', { text: '', attachments: [] });
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    expect(boxEl().value).toBe('');
  });
  it('typed words with nothing sent are carried exactly once to the new tab', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('TYPED-ONCE');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('TYPED-ONCE'));
  });
});

describe('rig L11: words put back into the lingering old tab after the swap started are carried when it finally goes', () => {
  const sentence = () => expect(document.body.textContent).toMatch(/wasn.t sent/i);
  it('Enter on the lingering tab, refused, then the replacement is named: the words (read live at that moment) are in the new tab', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('L11-WORDS');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W'));       // swap started, nothing named yet
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'L11-WORDS', content: 'L11-WORDS', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-WORDS'));
    act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-WORDS'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
    sentence();
  });
  it('nobody ever names the replacement (the window was not told): when the linger runs out the words go to the tab made meanwhile', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('L11-UNNAMED');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W'));
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'L11-UNNAMED', content: 'L11-UNNAMED', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-UNNAMED'));
    act(() => api!.expire('X'));
    await vi.waitFor(() => expect(boxEl().value).toBe('L11-UNNAMED'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
  });
});

describe('focus through a move (rig: "the box lost focus to BODY")', () => {
  it('a blurred box stays as the person left it through the swap (nothing steals focus), and Enter on the page body still sends (the app\'s own type-anywhere rule)', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('BODY-ENTER');
    boxEl().blur(); expect(document.activeElement).toBe(document.body);
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    expect(document.activeElement).toBe(document.body);              // not pulled into the box by the swap
    const nativeSend = vi.fn(() => new Promise(() => {})); (window as any).claude.native.send = nativeSend;
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await vi.waitFor(() => expect(nativeSend).toHaveBeenCalledTimes(1));
  });
  it('a focused box keeps focus from the start of the move to the end of the swap (and is the same box element)', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('FOCUSED'); const el = boxEl(); el.focus();
    for (const step of [() => api!.destroyed('X', undefined, true), () => api!.create('W'), () => api!.destroyed('X', 'W')]) {
      act(step); expect(boxEl()).toBe(el); expect(document.activeElement).toBe(el);
    }
  });
});

describe('the sentence does not linger (rig L)', () => {
  it('it goes when the words are cleared from the box', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('GONE-WHEN-CLEARED');
    const send = pressEnter('X', 'GONE-WHEN-CLEARED');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    type('');
    await vi.waitFor(() => expect(document.body.textContent).not.toMatch(/wasn.t sent/i));
  });
  it('it goes with the old tab when another device later takes the chat and the tab is replaced', async () => {
    render(<Harness follow={createHandOverFollow()} />);
    tab('X'); type('TAB-OWNER');
    const send = pressEnter('X', 'TAB-OWNER');
    await send.answer(MOVING);
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/wasn.t sent/i));
    act(() => api!.destroyed('X')); act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    type('');
    act(() => api!.destroyed('W')); act(() => api!.create('L')); act(() => api!.destroyed('W', 'L'));
    expect(document.body.textContent).not.toMatch(/wasn.t sent/i);
  });
});

describe('rig M4: the watch tab could not be opened at all (refused "gone")', () => {
  it('no replacement ever appears and words are in the box: the old tab stays, with its words, instead of an empty window', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('M4-WORDS');
    act(() => api!.destroyed('X', undefined, true));          // the session ended; the open will be refused
    act(() => api!.expire('X'));                              // the wait ran out and nothing was created
    expect(document.querySelector('textarea')).not.toBeNull();
    expect(boxEl().value).toBe('M4-WORDS');
    expect(document.body.textContent).not.toMatch(/No active session/);
  });
  it('the words of a refused Enter in that situation are in the box that stays, with the sentence', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('M4-ENTER');
    act(() => api!.destroyed('X', undefined, true));
    queueAction = vi.fn(); (window as any).claude.session.queue.action = queueAction;
    fireEvent.change(boxEl(), { target: { value: '' } });
    sendToClaudeCode({ sessionId: 'X', provider: 'claude', ptyText: 'M4-ENTER', content: 'M4-ENTER', paths: [], dispatch: vi.fn() });
    await vi.waitFor(() => expect(boxEl().value).toBe('M4-ENTER'));
    act(() => api!.expire('X'));
    expect(boxEl().value).toBe('M4-ENTER');
    expect(document.body.textContent).toMatch(/wasn.t sent/i);
  });
  it('the replacement is named later: the staying tab is replaced and its words are carried', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('M4-LATER');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.expire('X'));
    act(() => api!.create('W')); act(() => api!.destroyed('X', 'W'));
    await vi.waitFor(() => expect(boxEl().value).toBe('M4-LATER'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
  });
  it('nothing in the box and no replacement: the tab goes (an empty dead tab is not worth keeping)', () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.expire('X'));
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('rig N7: words typed as the tab swap happens are not lost', () => {
  it('typing lands in the old box in the same instant the replacement is named: the words (and the carried ones) are in the new tab, once', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X'); type('BASE');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W'));
    act(() => { api!.destroyed('X', 'W'); fireEvent.change(boxEl(), { target: { value: 'BASE plus more' } }); });
    await vi.waitFor(() => expect(boxEl().value).toBe('BASE plus more'));
    expect(screen.getByTestId('sel')).toHaveTextContent('W');
  });
  it('the box was empty at the carry and the person types in the same instant: the new words arrive', async () => {
    render(<Harness follow={createHandOverFollow()} only />);
    tab('X');
    act(() => api!.destroyed('X', undefined, true)); act(() => api!.create('W'));
    act(() => { api!.destroyed('X', 'W'); fireEvent.change(boxEl(), { target: { value: 'ONLY-NEW' } }); });
    await vi.waitFor(() => expect(boxEl().value).toBe('ONLY-NEW'));
  });
});
