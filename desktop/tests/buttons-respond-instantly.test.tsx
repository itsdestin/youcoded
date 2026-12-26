// @vitest-environment jsdom
// Instant buttons on a phone: Stop, a permission answer, Close, Send and the permission-mode chip change the screen the moment they are pressed
// (marked "waiting"), then end one of three ways: the computer says yes (the mark goes, the change stays), says no (undone, and the person is told),
// or the connection drops (the screen WAITS, never guesses, and keeps whatever the record shows after the reconnect). Nothing is drawn twice or resent,
// and the computer's own window keeps its old behaviour. The screen half is real (store, reducer, actions); the computer is a stand-in whose
// replies the test releases by hand. Wording shown to people is never pinned: only that a notice appeared (or did not).
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { createChatStore, useChatState } from '../src/renderer/state/chat-context';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import { SessionRecords } from '../src/main/session-record';
import { openSession } from '../src/main/session-open';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import type { ChatAction } from '../src/renderer/state/chat-types';
import { setConnectionMode } from '../src/renderer/platform';
import { isPending, resetPendingForTests, registerPendingResume, reconcilePending, confirmPending, runPending } from '../src/renderer/state/pending-action';
import { stopTurn, turnWatchOf, answerPermission, STOP_SETTLE_MS } from '../src/renderer/state/phone-actions';
import { closeSession, setNativeModeNow, cycleClaudeModeNow } from '../src/renderer/state/phone-session-actions';
import { sendToNative, sendToClaudeCode, canDrawSendNow, CC_SEND_CHECK_MS } from '../src/renderer/state/submit-outgoing';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';
import { MODE_UNCHANGED, STOP_OFFLINE, STOP_UNSURE, closeUnconfirmed } from '../src/renderer/utils/notice-words';
import StopButton from '../src/renderer/components/StopButton';
import ToolCard from '../src/renderer/components/ToolCard';

const S = 'sess-1';
let up = true;
let toasts: string[] = [];
const onToast = (e: Event) => toasts.push((e as CustomEvent).detail.message);
const chatNotice = () => getChatNotice(S)?.text;   // Stop and the mode chip speak in the chat's own strip, not a floating toast

function phone() {
  const store = createChatStore();
  store.dispatch({ type: 'SESSION_INIT', sessionId: S });
  return { store, dispatch: (a: ChatAction) => act(() => store.dispatch(a)), session: () => store.getSession(S) };
}
type Phone = ReturnType<typeof phone>;
/** Real components over the same kind of store. */
function mounted(ui: React.ReactElement) {
  const { wrapper, store } = makeStoreWrapper([S]);
  const view = render(ui, { wrapper });
  return { view, store, dispatch: (a: ChatAction) => act(() => store.dispatch(a)), session: () => store.getSession(S) };
}
function deferred<T = unknown>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const lostAnswer = () => Object.assign(new Error('lost'), { outcomeUnknown: true });
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const settleMicro = async (fn: () => void) => { await act(async () => { fn(); await Promise.resolve(); }); };

function wire() {
  const claude: any = {
    session: { canSend: () => up, sendInput: vi.fn(), respondToPermission: vi.fn(), destroy: vi.fn(), list: vi.fn(async () => []) },
    native: { interrupt: vi.fn(), send: vi.fn(), setPermissionMode: vi.fn() },
    remote: { broadcastAction: vi.fn() },
  };
  (window as any).claude = claude;
  return claude;
}

beforeEach(() => {
  up = true; toasts = [];
  resetPendingForTests();
  window.addEventListener(APP_NOTICE_EVENT, onToast);
  setConnectionMode('remote');   // a phone, or the Android app paired to a computer
});
afterEach(() => {
  window.removeEventListener(APP_NOTICE_EVENT, onToast);
  clearChatNotice(S);
  setConnectionMode('local');
  resetPendingForTests();
  delete (window as any).claude;
  vi.useRealTimers();
});

// ----------------------------------------------------------------------------------------------------------------------------------- Stop
describe('Stop', () => {
  function turnRunning(p: Phone) {
    p.dispatch({ type: 'USER_PROMPT', sessionId: S, content: 'build it', timestamp: 1 });
    p.dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u1', text: 'build it', timestamp: 2 } as ChatAction);
    p.dispatch({ type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: S, uuid: 'a1', text: 'working', timestamp: 3 } as ChatAction);
  }
  const interrupt = (): ChatAction => ({ type: 'TRANSCRIPT_INTERRUPT', sessionId: S, uuid: 'i1', timestamp: 9, kind: 'plain' } as ChatAction);
  const watch = (p: Phone) => ({ running: () => p.session().isThinking, subscribe: (cb: () => void) => p.store.subscribeSession(S, cb) });
  const press = (p: Phone, provider: 'claude' | 'native' = 'claude') => act(() => stopTurn({ sessionId: S, provider, turn: watch(p) }));
  const interrupted = (p: Phone) => [...p.session().assistantTurns.values()].filter((t: any) => t.stopReason === 'interrupted').length;

  it('an Antigravity chat\'s Stop goes to the interrupt channel (main turns it into session/cancel), never Claude\'s Escape, at the computer', () => {
    const w = wire(); const p = phone(); turnRunning(p);
    setConnectionMode('local');
    stopTurn({ sessionId: S, provider: 'antigravity', turn: watch(p) });
    expect(w.native.interrupt).toHaveBeenCalledWith(S);
    expect(w.session.sendInput).not.toHaveBeenCalled();
  });

  it('an Antigravity chat shows that Stop was heard on the computer too, because agy may take ten seconds; a Claude Code chat there is unchanged', async () => {
    vi.useFakeTimers();
    const w = wire();
    setConnectionMode('local');
    const p = mounted(<StopButton sessionId={S} provider="antigravity" visible live />);
    turnRunning(p as unknown as Phone);
    const button = screen.getByRole('button', { name: 'Stop generating' });
    fireEvent.click(button);
    expect(button).toHaveAttribute('data-stopping', 'true');
    act(() => stopTurn({ sessionId: S, provider: 'antigravity', turn: turnWatchOf(p.store, S, 'antigravity') })); // Escape, pressed as well
    expect(w.native.interrupt).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); }); // the ten seconds, and time to replace the program
    expect(chatNotice()).toBeUndefined();
    expect(button).toHaveAttribute('data-stopping', 'true');
    // The turn ends and a message sent meanwhile starts the next one in the same redraw: the new turn can be stopped again.
    act(() => p.store.dispatchMany([interrupt(), { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u2', text: 'and now this', timestamp: 10 } as ChatAction]));
    expect(p.session().isThinking).toBe(true);
    expect(button).not.toHaveAttribute('data-stopping');

    expect(isPending(`stop:${S}`)).toBe(false);
    act(() => stopTurn({ sessionId: S, provider: 'claude', turn: turnWatchOf(p.store, S, 'claude') }));
    expect(isPending(`stop:${S}`)).toBe(false);
  });

  it('marks stopping at once, sends once, ignores a second press, and the transcript\'s interrupt confirms it without a second "Interrupted"', () => {
    const w = wire(); const p = phone(); turnRunning(p);
    press(p);
    expect(isPending(`stop:${S}`)).toBe(true);
    expect(w.session.sendInput).toHaveBeenCalledTimes(1);
    expect(w.session.sendInput).toHaveBeenCalledWith(S, '\x1b');
    expect(interrupted(p)).toBe(0);                       // the press itself draws nothing on the timeline
    press(p);
    expect(w.session.sendInput).toHaveBeenCalledTimes(1);
    p.dispatch(interrupt());
    expect(isPending(`stop:${S}`)).toBe(false);
    expect(p.session().isThinking).toBe(false);
    p.dispatch(interrupt());                              // a reconnect replays the same event
    expect(interrupted(p)).toBe(1);
    expect(toasts).toEqual([]);
    expect(chatNotice()).toBeUndefined();                 // a stop that worked says nothing
  });

  it('a native chat is stopped in-process, never with an ESC byte', () => {
    const w = wire(); const p = phone(); turnRunning(p);
    press(p, 'native');
    expect(w.native.interrupt).toHaveBeenCalledWith(S);
    expect(w.session.sendInput).not.toHaveBeenCalled();
    expect(isPending(`stop:${S}`)).toBe(true);
  });

  it('a turn that already ended (or ends by itself while the stop is on its way) clears the mark with nothing said', () => {
    wire(); const idle = phone();
    press(idle);
    expect(isPending(`stop:${S}`)).toBe(false);          // the button was stale: nothing to wait for
    resetPendingForTests();
    const p = phone(); turnRunning(p); press(p);
    p.dispatch({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: S, uuid: 'end', timestamp: 8, stopReason: null, model: null, anthropicRequestId: null, usage: null } as ChatAction);
    expect(isPending(`stop:${S}`)).toBe(false);
    expect(chatNotice()).toBeUndefined();
  });

  it('offline: nothing is sent, no mark is drawn, and the chat says it was not sent', () => {
    const w = wire(); const p = phone(); turnRunning(p);
    up = false; press(p);
    expect(isPending(`stop:${S}`)).toBe(false);
    expect(w.session.sendInput).not.toHaveBeenCalled();
    expect(chatNotice()).toBe(STOP_OFFLINE);
    expect(toasts).toEqual([]);
  });

  it('still running after the wait: the mark goes, the person is told, and a NEW press sends again (never an automatic resend)', async () => {
    vi.useFakeTimers();
    const w = wire(); const p = phone(); turnRunning(p);
    registerPendingResume(async () => {});
    press(p);
    await flush(STOP_SETTLE_MS + 10);
    expect(isPending(`stop:${S}`)).toBe(false);
    expect(chatNotice()).toBe(STOP_UNSURE);
    expect(w.session.sendInput).toHaveBeenCalledTimes(1);
    press(p);
    expect(w.session.sendInput).toHaveBeenCalledTimes(2);
  });

  it('connection drops: the mark stays while offline; after the reconnect it goes quietly if the record shows the end, and is undone with a notice if the turn is still going', async () => {
    vi.useFakeTimers();
    for (const ended of [true, false]) {
      resetPendingForTests(); clearChatNotice(S); up = true;
      wire(); const p = phone(); turnRunning(p);
      press(p);
      up = false;
      await flush(STOP_SETTLE_MS * 3);
      expect(isPending(`stop:${S}`)).toBe(true);          // offline: the screen waits, it does not decide
      expect(chatNotice()).toBeUndefined();
      up = true;
      if (ended) p.dispatch(interrupt());                 // the reconnect's fill replays what was missed
      await act(async () => { await reconcilePending(); });
      expect(isPending(`stop:${S}`)).toBe(false);
      expect(!!chatNotice()).toBe(!ended);
    }
  });

  it('the computer\'s own window sends the one plain write: no mark, no notice', () => {
    setConnectionMode('local');
    const w = wire(); const p = phone(); turnRunning(p);
    press(p);
    expect(w.session.sendInput).toHaveBeenCalledWith(S, '\x1b');
    expect(isPending(`stop:${S}`)).toBe(false);
    expect(chatNotice()).toBeUndefined();
  });

  it('the Stop button is disabled and busy while waiting, and live again once the mark is undone', async () => {
    vi.useFakeTimers();
    wire(); registerPendingResume(async () => {});
    const p = mounted(<StopButton sessionId={S} provider="claude" visible live />);
    turnRunning(p as any);
    const button = () => screen.getByRole('button', { name: /stop/i });
    expect(button()).not.toBeDisabled();
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    expect(button().getAttribute('aria-busy')).toBe('true');
    await flush(STOP_SETTLE_MS + 10);
    expect(button()).not.toBeDisabled();
  });
});

// ------------------------------------------------------------------------------------------------------------------------ Permission answer
describe('Permission answer', () => {
  const ask = (p: Phone) => {
    p.dispatch({ type: 'TRANSCRIPT_TOOL_USE', sessionId: S, uuid: 'tu', toolUseId: 'tool-1', toolName: 'Bash', toolInput: { command: 'ls' }, timestamp: 4 } as ChatAction);
    p.dispatch({ type: 'PERMISSION_REQUEST', sessionId: S, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-1' });
  };
  const reAsk = (p: Phone) => p.dispatch({ type: 'PERMISSION_REQUEST', sessionId: S, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-1' });
  const card = (p: Phone) => p.session().toolCalls.get('tool-1')!;
  const answer = (p: Phone, decision: object = { decision: { behavior: 'allow' } }) =>
    act(() => { answerPermission({ sessionId: S, requestId: 'req-1', decision, dispatch: p.store.dispatch, tools: () => p.session().toolCalls, broadcast: (window as any).claude.remote.broadcastAction }); });
  /** A phone showing an open ask whose reply the test controls. */
  function asked() {
    const w = wire(); const reply = deferred<boolean>(); w.session.respondToPermission.mockReturnValue(reply.promise);
    const p = phone(); ask(p);
    return { w, reply, p };
  }
  const backAnswerable = (p: Phone) => {
    expect(card(p).status).toBe('awaiting-approval');
    expect(card(p).requestId).toBe('req-1');
    expect(card(p).answerUnconfirmed).toBe(true);
    expect(card(p).answerPending).toBeUndefined();
  };

  it('Yes, No and Always allow each draw the card answered before any reply, send once, and tell other screens only after confirmation', async () => {
    for (const decision of [{ decision: { behavior: 'allow' } }, { decision: { behavior: 'deny' } }, { decision: { behavior: 'allow' }, updatedPermissions: [{ rule: 'x' }] }]) {
      resetPendingForTests();
      const { w, reply, p } = asked();
      expect(card(p).status).toBe('awaiting-approval');
      answer(p, decision);
      expect(card(p).status).toBe('running');
      expect(card(p).requestId).toBeUndefined();
      expect(card(p).answerPending).toEqual({ requestId: 'req-1', inFlight: true });
      expect(w.session.respondToPermission).toHaveBeenCalledTimes(1);
      expect(w.session.respondToPermission).toHaveBeenCalledWith('req-1', decision);
      expect(w.remote.broadcastAction).not.toHaveBeenCalled();
      reAsk(p);                                           // a beat already in the air must not bring the card back
      expect(card(p).status).toBe('running');
      await settleMicro(() => reply.resolve(true));
      expect(card(p).answerPending).toBeUndefined();
      expect(w.remote.broadcastAction).toHaveBeenCalledWith({ type: 'PERMISSION_RESPONDED', sessionId: S, requestId: 'req-1' });
    }
  });

  it('after confirmation the tool result lands on the same single card', async () => {
    const { reply, p } = asked();
    answer(p);
    await settleMicro(() => reply.resolve(true));
    p.dispatch({ type: 'TRANSCRIPT_TOOL_RESULT', sessionId: S, uuid: 'tr', toolUseId: 'tool-1', result: 'ok', isError: false, timestamp: 5 } as ChatAction);
    expect(card(p).status).toBe('complete');
    expect([...p.session().toolCalls.values()].filter((t) => t.toolName === 'Bash')).toHaveLength(1);
  });

  it('refused: "already closed" expires the card like the computer\'s own; an error puts it back answerable, and a second try is possible', async () => {
    let t = asked();
    answer(t.p);
    await settleMicro(() => t.reply.resolve(false));
    expect(card(t.p).answerPending).toBeUndefined();
    expect(card(t.p).status).toBe('failed');
    expect(t.w.remote.broadcastAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'PERMISSION_EXPIRED', reason: 'delivery-failed' }));

    resetPendingForTests();
    t = asked();
    answer(t.p);
    await settleMicro(() => t.reply.reject(new Error('host failed')));
    backAnswerable(t.p);
    expect(t.w.remote.broadcastAction).not.toHaveBeenCalled();
    t.w.session.respondToPermission.mockResolvedValue(true);
    answer(t.p);
    expect(t.w.session.respondToPermission).toHaveBeenCalledTimes(2);
  });

  it('connection drops while the ask is still listed open: the card waits, then comes back answerable after the fill; nothing is resent', async () => {
    const { w, reply, p } = asked();
    answer(p); up = false;
    await settleMicro(() => reply.reject(lostAnswer()));
    expect(card(p).status).toBe('running');               // the screen does not guess
    expect(card(p).answerPending).toEqual({ requestId: 'req-1', inFlight: false });
    up = true;
    reAsk(p);
    await act(async () => { await reconcilePending(); });
    backAnswerable(p);
    expect(w.session.respondToPermission).toHaveBeenCalledTimes(1);
    expect(isPending('perm:req-1')).toBe(false);
  });

  // The computer's side is the REAL record and the REAL `session:open` answer, played into the real reducer the way App plays it.
  function realHost() {
    const records = new SessionRecords(); records.begin(S);
    const askEvent = { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'req-1', tool_name: 'Bash', tool_input: { command: 'ls' } }, timestamp: 1 } as any;
    records.note(S, 'hook:event', askEvent);
    const cursor = { epoch: records.epochOf(S)!, seq: records.resume(S, null)!.headSeq };
    const deps = { records, knows: () => true, native: () => null, page: async () => ({ events: [], cursor: null, hasMore: false }) } as any;
    const replies: any[] = [];
    const resume = (p: Phone) => async () => {
      const reply: any = await openSession(deps, { sessionId: S, have: cursor }, { remote: true });
      replies.push(reply);
      for (const push of reply.after as Array<{ type: string; payload: any }>) {
        if (push.type === 'hook:event') { const a = hookEventToAction(push.payload); if (a) p.store.dispatch(a); }
        else if (push.type === 'hook:replay-complete') p.store.dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId: S, pendingRequestIds: push.payload.pendingRequestIds });
      }
      return 'ok';
    };
    return { askEvent, resume, replies, resolve: () => records.note(S, 'hook:event', { type: 'PermissionResolved', sessionId: S, payload: { _requestId: 'req-1' }, timestamp: 2 } as any) };
  }
  async function answeredWithLostReply(host: ReturnType<typeof realHost>) {
    const w = wire(); const reply = deferred<boolean>(); w.session.respondToPermission.mockReturnValue(reply.promise);
    const p = phone();
    p.dispatch({ type: 'TRANSCRIPT_TOOL_USE', sessionId: S, uuid: 'tu', toolUseId: 'tool-1', toolName: 'Bash', toolInput: { command: 'ls' }, timestamp: 4 } as ChatAction);
    p.dispatch(hookEventToAction(host.askEvent)!);
    answer(p);
    await settleMicro(() => reply.reject(lostAnswer()));
    return { w, p };
  }

  it('after a timeout the computer\'s own list decides: still listed means the answer never arrived (card back, note); no longer listed means it did (stays answered, others told)', async () => {
    vi.useFakeTimers();
    for (const stillListed of [true, false]) {
      resetPendingForTests();
      const host = realHost();
      const { w, p } = await answeredWithLostReply(host);
      if (!stillListed) host.resolve();
      registerPendingResume(host.resume(p));
      await flush(7100);
      expect(host.replies[0].resume).toBe('events');
      expect(host.replies[0].after.some((x: any) => x.type === 'hook:event')).toBe(!stillListed || false);   // the list is the only evidence when still open
      if (stillListed) backAnswerable(p);
      else {
        expect(card(p).status).toBe('running');
        expect(card(p).answerPending).toBeUndefined();
        expect(card(p).answerUnconfirmed).toBeUndefined();
        expect(w.remote.broadcastAction).toHaveBeenCalledWith({ type: 'PERMISSION_RESPONDED', sessionId: S, requestId: 'req-1' });
      }
      expect(w.session.respondToPermission).toHaveBeenCalledTimes(1);
      expect(isPending('perm:req-1')).toBe(false);
    }
  });

  it('a record that cannot be read is never taken as confirmation: a failing, empty or throwing resume sends the card back answerable (a failing one is asked three times)', async () => {
    vi.useFakeTimers();
    const failing = vi.fn(async () => 'failed');
    const resumes: Array<() => Promise<unknown>> = [failing, async () => 'ok', async () => { throw new Error('socket closed'); }];
    for (const resume of resumes) {
      resetPendingForTests();
      const { w, p } = await answeredWithLostReply(realHost());
      registerPendingResume(resume);
      await flush(7000 * 4);
      backAnswerable(p);
      expect(w.session.respondToPermission).toHaveBeenCalledTimes(1);
    }
    expect(failing).toHaveBeenCalledTimes(3);
  });

  it('a fill that lists the ask while the answer is still on its way leaves the card answered; the real tool-use replacing a synthetic card keeps the mark', () => {
    const t = asked();
    answer(t.p);
    t.p.dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId: S, pendingRequestIds: ['req-1'] });
    expect(card(t.p).status).toBe('running');
    expect(card(t.p).answerPending?.inFlight).toBe(true);

    resetPendingForTests();
    const w = wire(); w.session.respondToPermission.mockReturnValue(deferred<boolean>().promise);
    const p = phone();
    p.dispatch({ type: 'PERMISSION_REQUEST', sessionId: S, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-1' });   // ask before its tool-use
    answer(p);
    p.dispatch({ type: 'TRANSCRIPT_TOOL_USE', sessionId: S, uuid: 'tu', toolUseId: 'tool-1', toolName: 'Bash', toolInput: { command: 'ls' }, timestamp: 4 } as ChatAction);
    expect(card(p).answerPending?.requestId).toBe('req-1');
    reAsk(p);
    expect(card(p).status).toBe('running');
  });

  it('an ask with no request id never matches a card; the computer\'s own window is not taken over', () => {
    wire(); const p = phone(); ask(p);
    expect(() => p.dispatch({ type: 'PERMISSION_REQUEST', sessionId: S, toolName: 'Bash', input: { command: 'ls' } } as any)).not.toThrow();
    expect(card(p).status).toBe('awaiting-approval');
    setConnectionMode('local');
    const taken = answerPermission({ sessionId: S, requestId: 'req-1', decision: {}, dispatch: p.store.dispatch, tools: () => p.session().toolCalls });
    expect(taken).toBe(false);
    expect(card(p).status).toBe('awaiting-approval');
  });

  it('on the card: pressing Yes removes the buttons at once, and a quiet "waiting" line shows only if the wait is noticeable', async () => {
    vi.useFakeTimers();
    const w = wire(); w.session.respondToPermission.mockReturnValue(deferred<boolean>().promise);
    function Harness() { const s = useChatState(S); const t = s.toolCalls.get('tool-1'); return t ? <ToolCard tool={t} sessionId={S} /> : null; }
    const p = mounted(<Harness />);
    ask(p as any);
    const yes = () => screen.queryByRole('button', { name: /^Yes|Allow/i });
    fireEvent.click(yes()!);
    expect(yes()).toBeNull();
    expect(screen.queryByTestId('tool-card-answer-pending')).toBeNull();
    await flush(800);
    expect(screen.getByTestId('tool-card-answer-pending')).toBeInTheDocument();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ Close
describe('Close', () => {
  /** App's side of closing "b": a list of conversations and the open one. */
  function strip() {
    const state = { ids: ['a', 'b', 'c'], open: 'b' as string | null };
    return {
      state,
      leave: vi.fn(() => { const moved = state.ids.filter((i) => i !== 'b')[0]; state.open = moved; return () => { if (state.open === moved) state.open = 'b'; }; }),
      finish: vi.fn(() => { state.ids = state.ids.filter((i) => i !== 'b'); }),
    };
  }
  const close = (s: ReturnType<typeof strip>, destroy: () => Promise<unknown>, list: () => Promise<Array<{ id: string }>> = async () => s.state.ids.map((id) => ({ id }))) =>
    act(() => { closeSession({ id: 'b', name: 'Build', destroy, list, leave: s.leave, finish: s.finish }); });
  function started(list?: () => Promise<Array<{ id: string }>>) {
    const w = wire(); const s = strip(); const reply = deferred<boolean>();
    close(s, () => { w.session.destroy('b'); return reply.promise; }, list);
    return { w, s, reply };
  }

  it('leaves the strip and moves the screen at once; either "closed" or "already gone" from the computer finishes the removal exactly once, quietly', async () => {
    for (const answer of [true, false]) {
      resetPendingForTests();
      const { s, reply } = started();
      expect(isPending('close:b')).toBe(true);             // App hides every pill whose key is pending
      expect(s.state.open).toBe('a');
      expect(s.finish).not.toHaveBeenCalled();
      await settleMicro(() => reply.resolve(answer));
      expect(isPending('close:b')).toBe(false);
      expect(s.finish).toHaveBeenCalledTimes(1);
      expect(toasts).toEqual([]);
    }
  });

  it('the computer\'s own "closed" notice can arrive first: the mark goes at once and the late reply changes nothing', async () => {
    const { s, reply } = started();
    act(() => confirmPending('close:b'));
    expect(isPending('close:b')).toBe(false);
    await settleMicro(() => reply.resolve(true));
    expect(s.finish).toHaveBeenCalledTimes(1);
  });

  it('refused (any reason): the conversation and selection come back and the person is told once; the technical reason goes only to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { s, reply } = started();
    await settleMicro(() => reply.reject(new Error('Session is busy handing off')));
    expect(isPending('close:b')).toBe(false);
    expect(s.state.open).toBe('b');
    expect(s.finish).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).not.toContain('busy handing off');
    expect(toasts[0]).not.toBe(closeUnconfirmed('"Build"'));   // a refusal and a lost reply tell the person different things
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'Session is busy handing off');
    warn.mockRestore();
  });

  it('connection drops: it stays hidden while offline, then the computer\'s own list decides (still there: back with a notice; gone: finished quietly); nothing is resent', async () => {
    for (const listed of [true, false]) {
      resetPendingForTests(); toasts = []; up = true;
      const { w, s, reply } = started(async () => listed ? [{ id: 'a' }, { id: 'b' }, { id: 'c' }] : [{ id: 'a' }, { id: 'c' }]);
      up = false;
      await settleMicro(() => reply.reject(lostAnswer()));
      expect(isPending('close:b')).toBe(true);
      up = true;
      await act(async () => { await reconcilePending(); });
      expect(isPending('close:b')).toBe(false);
      expect(s.state.open).toBe(listed ? 'b' : 'a');
      expect(s.finish).toHaveBeenCalledTimes(listed ? 0 : 1);
      expect(toasts).toHaveLength(listed ? 1 : 0);
      if (listed) expect(toasts[0]).toBe(closeUnconfirmed('"Build"'));   // the "it is back" notice, not the refusal one
      expect(w.session.destroy).toHaveBeenCalledTimes(1);
    }
  });

  it('connection drops and the list cannot be read: it is asked again, and after three failures the conversation is put back rather than left hidden', async () => {
    vi.useFakeTimers();
    const list = vi.fn(async () => { throw new Error('timed out'); });
    const { w, s, reply } = started(list);
    await settleMicro(() => reply.reject(lostAnswer()));
    await flush(8000 * 4);
    expect(list).toHaveBeenCalledTimes(3);
    expect(isPending('close:b')).toBe(false);
    expect(s.state.open).toBe('b');
    expect(toasts).toHaveLength(1);
    expect(w.session.destroy).toHaveBeenCalledTimes(1);
  });

  it('the computer\'s own window closes the old way: the one call, nothing hidden', () => {
    setConnectionMode('local');
    const w = wire(); const s = strip();
    close(s, async () => w.session.destroy('b'));
    expect(w.session.destroy).toHaveBeenCalledWith('b');
    expect(isPending('close:b')).toBe(false);
    expect(s.leave).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------- Send
describe('Send', () => {
  const bubbles = (p: Phone) => p.session().timeline.filter((e: any) => e.kind === 'user') as any[];
  const nativeSend = (p: Phone, instant = true) => sendToNative({ sessionId: S, provider: 'native', ptyText: 'hello', content: 'hello', paths: [], dispatch: p.store.dispatch, instant });
  const sendNow = async (p: Phone, instant = true) => { let out: any; await act(async () => { out = await nativeSend(p, instant); }); return out; };
  const watchChecks = () => { const checks: Event[] = []; const on = (e: Event) => checks.push(e); window.addEventListener('youcoded:check-sends', on); return { checks, stop: () => window.removeEventListener('youcoded:check-sends', on) }; };

  it('an idle native chat draws the bubble before the computer answers (with its send id and a thinking state), and the echo confirms that one bubble', async () => {
    const w = wire(); const reply = deferred<any>(); w.native.send.mockReturnValue(reply.promise);
    const p = phone();
    let out: Promise<any>;
    act(() => { out = nativeSend(p); });
    expect(bubbles(p)).toHaveLength(1);
    expect(bubbles(p)[0].pending).toBe(true);
    expect(bubbles(p)[0].sendId).toBeTruthy();
    expect(p.session().isThinking).toBe(true);
    await act(async () => { reply.resolve({ status: 'sent' }); await out!; });
    p.dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u1', text: 'hello', timestamp: 5 } as ChatAction);
    expect(bubbles(p)).toHaveLength(1);
    expect(bubbles(p)[0].pending).toBe(false);
  });

  it('only a completely quiet chat gets the instant bubble: a turn, a tool, a waiting message or no chat at all does not', () => {
    const quiet = phone().session();
    expect(canDrawSendNow(quiet)).toBe(true);
    for (const busy of [undefined, { ...quiet, isThinking: true }, { ...quiet, currentTurnId: 'turn-1' }, { ...quiet, activeTurnToolIds: new Set(['t']) }, { ...quiet, queuedMessages: [{ queueId: 'q', content: 'x', timestamp: 1 }] }])
      expect(canDrawSendNow(busy as any)).toBe(false);
  });

  it('with instant off (a running turn, or the computer\'s own window) the bubble waits for the computer\'s answer; a queued message draws none', async () => {
    const w = wire(); const reply = deferred<any>(); w.native.send.mockReturnValue(reply.promise);
    const p = phone();
    let out: Promise<any>;
    act(() => { out = nativeSend(p, false); });
    expect(bubbles(p)).toHaveLength(0);
    await act(async () => { reply.resolve({ status: 'queued' }); await out!; });
    expect(bubbles(p)).toHaveLength(0);                    // the queue strip is the computer's
    setConnectionMode('local');
    w.native.send.mockResolvedValue({ status: 'sent' });
    await sendNow(p, false);
    expect(bubbles(p)).toHaveLength(1);
  });

  it('refused or found-running: the bubble comes down and no spinner stays; failure is reported so the composer keeps the words, a redirect to the queue is not a failure', async () => {
    const w = wire(); const p = phone();
    w.native.send.mockResolvedValue({ status: 'failed', reason: 'not-live' });
    expect((await sendNow(p)).status).toBe('failed');
    expect(bubbles(p)).toHaveLength(0);
    expect(p.session().isThinking).toBe(false);
    resetPendingForTests();
    w.native.send.mockResolvedValue({ status: 'queued' });
    expect((await sendNow(p)).status).toBe('queued');
    expect(bubbles(p)).toHaveLength(0);
  });

  it('connection drops: the bubble STAYS marked unsure, a record check is requested, and nothing is resent', async () => {
    const w = wire(); w.native.send.mockRejectedValue(lostAnswer());
    const p = phone(); const watch = watchChecks();
    const out = await sendNow(p);
    watch.stop();
    expect(out.status).toBe('unsure');
    expect(bubbles(p)).toHaveLength(1);
    expect(bubbles(p)[0].sendNote).toBe('unsure');
    expect(watch.checks).toHaveLength(1);
    expect(w.native.send).toHaveBeenCalledTimes(1);
  });

  it('Claude Code: the bubble is up before the write; a phone asks the record once a few seconds on, the computer\'s own window never does', async () => {
    for (const mode of ['remote', 'local'] as const) {
      setConnectionMode(mode); vi.useFakeTimers(); resetPendingForTests();
      const w = wire(); const p = phone(); const watch = watchChecks();
      act(() => { sendToClaudeCode({ sessionId: S, provider: 'claude', ptyText: 'hello', content: 'hello', paths: [], dispatch: p.store.dispatch }); });
      expect(bubbles(p)).toHaveLength(1);                  // before any timer ran: before the write itself
      expect(w.session.sendInput).not.toHaveBeenCalled();
      await flush(10);
      expect(w.session.sendInput).toHaveBeenCalledTimes(1);
      expect(watch.checks).toHaveLength(0);
      await flush(CC_SEND_CHECK_MS + 100);
      watch.stop();
      expect(watch.checks).toHaveLength(mode === 'remote' ? 1 : 0);
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------------- Permission mode
describe('Permission mode', () => {
  function modes(initial: string) {
    const m = new Map<string, string>([[S, initial]]);
    return { read: () => m.get(S), write: (mode: string) => { m.set(S, mode); } };
  }
  const NATIVE = ['ask', 'auto-edit', 'full-auto'];
  const nativeChip = (md: ReturnType<typeof modes>, set: () => Promise<unknown>, host: () => Promise<unknown> = async () => md.read()) =>
    act(() => { setNativeModeNow({ sessionId: S, from: 'ask', to: 'auto-edit', valid: NATIVE, read: md.read, write: md.write, set, readHost: host }); });
  const ccChip = (md: ReturnType<typeof modes>, w: any, to = 'auto-accept') =>
    act(() => { cycleClaudeModeNow({ sessionId: S, from: 'normal', to, read: md.read, write: md.write, sendKey: () => w.session.sendInput(S, '\x1b[Z') }); });

  it('native: the chip shows the new mode at once; the mode the computer APPLIED is what stays, even if it differs', async () => {
    wire(); const md = modes('ask'); const reply = deferred<string>();
    nativeChip(md, () => reply.promise);
    expect(md.read()).toBe('auto-edit');
    expect(isPending(`mode:${S}`)).toBe(true);
    await settleMicro(() => reply.resolve('full-auto'));
    expect(md.read()).toBe('full-auto');
    expect(isPending(`mode:${S}`)).toBe(false);
    expect(chatNotice()).toBeUndefined();
  });

  it('native refused (an {ok:false} answer or a rejection): the old mode is back with a notice; a newer mode pushed meanwhile is NOT overwritten by the undo', async () => {
    wire(); let md = modes('ask'); let reply = deferred<unknown>();
    nativeChip(md, () => reply.promise);
    await settleMicro(() => reply.resolve({ ok: false, error: 'no' }));
    expect(md.read()).toBe('ask');
    expect(isPending(`mode:${S}`)).toBe(false);
    expect(chatNotice()).toBe(MODE_UNCHANGED);
    clearChatNotice(S);
    md = modes('ask'); reply = deferred<unknown>();
    nativeChip(md, () => reply.promise);
    md.write('full-auto');                                 // another device changed it
    await settleMicro(() => reply.reject(new Error('refused')));
    expect(md.read()).toBe('full-auto');
  });

  it('native, connection drops: the screen waits, then asks the computer what the mode is; whatever it says stays (a notice only if the change did not take)', async () => {
    for (const hostSays of ['auto-edit', 'ask']) {
      resetPendingForTests(); clearChatNotice(S); up = true;
      wire(); const md = modes('ask'); const reply = deferred<unknown>();
      nativeChip(md, () => reply.promise, async () => hostSays);
      up = false;
      await settleMicro(() => reply.reject(lostAnswer()));
      expect(isPending(`mode:${S}`)).toBe(true);
      up = true;
      await act(async () => { await reconcilePending(); });
      expect(md.read()).toBe(hostSays);
      expect(isPending(`mode:${S}`)).toBe(false);
      expect(!!chatNotice()).toBe(hostSays === 'ask');
    }
  });

  it('native, connection drops and the computer cannot be asked: after three tries the old mode is put back with a notice', async () => {
    vi.useFakeTimers();
    wire(); const md = modes('ask'); const reply = deferred<unknown>();
    const host = vi.fn(async () => { throw new Error('timed out'); });
    nativeChip(md, () => reply.promise, host);
    await settleMicro(() => reply.reject(lostAnswer()));
    await flush(7000 * 4);
    expect(host).toHaveBeenCalledTimes(3);
    expect(md.read()).toBe('ask');
    expect(isPending(`mode:${S}`)).toBe(false);
    expect(chatNotice()).toBeTruthy();
  });

  it('Claude Code: Shift+Tab is sent once and the chip changes at once; the computer\'s reading confirms it, and a different reading wins without complaint', () => {
    for (const reading of ['auto-accept', 'plan']) {
      resetPendingForTests();
      const w = wire(); const md = modes('normal');
      ccChip(md, w, reading === 'plan' ? 'auto-accept' : 'auto-accept');
      expect(md.read()).toBe('auto-accept');
      expect(w.session.sendInput).toHaveBeenCalledWith(S, '\x1b[Z');
      expect(w.session.sendInput).toHaveBeenCalledTimes(1);
      expect(isPending(`mode:${S}`)).toBe(true);
      md.write(reading); act(() => confirmPending(`mode:${S}`));   // the host read the footer
      expect(md.read()).toBe(reading);
      expect(isPending(`mode:${S}`)).toBe(false);
      expect(chatNotice()).toBeUndefined();
    }
  });

  it('Claude Code: with no reading the old mode is back and the person is told, never resent; after a drop it is only asked about once online again', async () => {
    vi.useFakeTimers();
    let w = wire(); let md = modes('normal');
    registerPendingResume(async () => {});
    ccChip(md, w);
    await flush(7000);
    expect(md.read()).toBe('normal');
    expect(isPending(`mode:${S}`)).toBe(false);
    expect(chatNotice()).toBeTruthy();
    expect(w.session.sendInput).toHaveBeenCalledTimes(1);

    resetPendingForTests(); clearChatNotice(S);
    w = wire(); md = modes('normal');
    const resume = vi.fn(async () => { md.write('auto-accept'); confirmPending(`mode:${S}`); });
    registerPendingResume(resume);
    ccChip(md, w);
    up = false;
    await flush(20000);
    expect(isPending(`mode:${S}`)).toBe(true);
    expect(resume).not.toHaveBeenCalled();                 // no asking while there is no connection
    up = true;
    await act(async () => { await reconcilePending({ resume: true }); });
    expect(resume).toHaveBeenCalledWith(S);
    expect(md.read()).toBe('auto-accept');
    expect(isPending(`mode:${S}`)).toBe(false);
  });

  it('the computer\'s own window: both chips decline, so App\'s existing code runs unchanged', () => {
    setConnectionMode('local');
    wire(); const md = modes('ask');
    expect(setNativeModeNow({ sessionId: S, from: 'ask', to: 'auto-edit', valid: NATIVE, read: md.read, write: md.write, set: async () => 'auto-edit', readHost: async () => 'ask' })).toBe(false);
    expect(cycleClaudeModeNow({ sessionId: S, from: 'normal', to: 'plan', read: md.read, write: md.write, sendKey: () => {} })).toBe(false);
    expect(md.read()).toBe('ask');
  });
});

// ----------------------------------------------------------------------------------------------------------------------------- the shared helper
describe('the waiting-mark helper', () => {
  it('applies once per key while unconfirmed, and an undo never runs after the record confirmed first', async () => {
    wire();
    const apply = vi.fn(); const first = deferred<'answered'>();
    const mk = () => ({ key: 'k', apply, send: () => first.promise, undo: vi.fn(), check: () => 'present' as const });
    const a = runPending(mk());
    expect(await runPending(mk())).toBe('duplicate');
    expect(apply).toHaveBeenCalledTimes(1);
    first.resolve('answered');
    expect(await a).toBe('confirmed');

    const confirm = vi.fn(); const undo = vi.fn(); const reply = deferred<'answered'>();
    const b = runPending({ key: 'k2', apply() {}, send: () => reply.promise, confirm, undo, check: () => 'absent' });
    confirmPending('k2');                                  // the record settled it first
    reply.resolve('answered');
    await b;
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(undo).not.toHaveBeenCalled();
  });
});
