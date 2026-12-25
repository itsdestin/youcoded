// @vitest-environment jsdom
// A move pressed during a reply waits and happens by itself when the reply ends, whichever question came in between (project files, model, offline, free space),
// from both ends. One press, one wait; Cancel ends it. Real windows and clicks; only the bridge to the engine is a stand-in.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const said = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/utils/announce', () => ({ announce: said }));

import { ChatProvider } from '../src/renderer/state/chat-context';
import { MoveDialog } from '../src/renderer/components/mesh/MoveChat';
import ContinueAsk from '../src/renderer/components/mesh/ContinueAsk';
import { continueHereAsking } from '../src/renderer/components/mesh/model-ask';
import { cancelPending } from '../src/renderer/components/mesh/pending-move';
import { MOVE_WAITS_LINE } from '../src/renderer/components/mesh/mesh-words';
import { dismissCopy, getCopy } from '../src/renderer/state/project-copy';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
const DESK = { id: 'bb', name: 'Desktop', isThis: false, online: true } as never;
const HERE = { id: 'aa', name: 'Laptop', isThis: true, online: true } as never;
const WATCH = { version: 'ab12', hostDevice: 'bb', state: 'live' };
const facts = (more: object = {}) => ({ ok: true, facts: { chatId: 'claude-code:c', targetName: 'Desktop', chatIsHere: true, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code', ...more } });
const busy = { ok: false, failure: { reason: 'reply-running' } };
const started = { ok: true, sessionId: 's', started: true };
let mesh: Record<string, ReturnType<typeof vi.fn>>;
let destroy: ReturnType<typeof vi.fn>;
let live: (e: unknown) => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as Record<string, unknown>).ResizeObserver = NoopResizeObserver;
  said.mockClear();
  destroy = vi.fn();
  mesh = {
    moveFacts: vi.fn(async () => facts()),
    moveChat: vi.fn(async () => ({ ok: true, chatId: 'claude-code:c' })),
    openChat: vi.fn(async () => ({ ok: true, sessionId: 'w1' })),
    continueHere: vi.fn(async () => started),
    cancelMove: vi.fn(async () => ({})),
    fetchProjectFacts: vi.fn(async () => ({ ok: false, failure: { reason: 'error' } })),
    fetchProjectActive: vi.fn(async () => ({ jobs: [] })),
    chats: vi.fn(async () => [{ chatId: 'claude-code:c', deviceName: 'Desktop' }]),
  };
  (window as unknown as { claude: unknown }).claude = {
    mesh, session: { destroy }, native: {}, models: {}, providers: { list: async () => [], catalog: async () => [] },
    on: { sessionLive: (cb: (e: unknown) => void) => { live = cb; return () => {}; } },
  };
});
afterEach(() => { cancelPending('t1'); dismissCopy('claude-code:c'); cleanup(); vi.useRealTimers(); });

const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await pass(); };
const dialog = (watch: unknown, target: unknown, onClose = () => {}) => <ChatProvider><MoveDialog sessionId="t1" watch={watch as never} devices={[HERE, DESK]} target={target as never} onClose={onClose} /></ChatProvider>;
const open = async (watch: unknown, target: unknown) => { const r = render(dialog(watch, target)); await pass(); return r; };
const waits = () => expect(screen.getByText(MOVE_WAITS_LINE)).toBeInTheDocument();

describe('Continue here: the project-files question during a reply', () => {
  beforeEach(() => { mesh.moveFacts.mockImplementation(async () => facts({ targetRefuses: 'project-missing' })); });

  it('waits, and continues by itself once the reply ends', async () => {
    mesh.continueHere.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    const closed = vi.fn();
    render(dialog(WATCH, HERE, closed)); await pass();
    await press(/continue without project files/i);
    waits();
    expect(closed).not.toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
    await pass(10_000);
    expect(mesh.continueHere).toHaveBeenCalledTimes(3);
    expect(mesh.continueHere).toHaveBeenLastCalledWith(expect.objectContaining({ version: 'ab12', talkOnly: true }));
    expect(destroy).toHaveBeenCalledWith('t1', { only: 'view' });
    expect(closed).toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
  });

  it('still happens after OK closes the popup, and opening it again shows the wait rather than the question', async () => {
    mesh.continueHere.mockResolvedValue(busy);
    const first = await open(WATCH, HERE);
    await press(/continue without project files/i);
    await press(/^ok$/i);
    first.unmount();
    const again = await open(WATCH, HERE);
    waits();
    expect(screen.queryByRole('button', { name: /continue without project files/i })).toBeNull();
    again.unmount();
    mesh.continueHere.mockResolvedValue(started);
    await pass(10_000);
    expect(destroy).toHaveBeenCalledWith('t1', { only: 'view' });
  });

  it('Cancel ends the wait', async () => {
    mesh.continueHere.mockResolvedValue(busy);
    await open(WATCH, HERE);
    await press(/continue without project files/i);
    await press(/^cancel$/i);
    const calls = mesh.continueHere.mock.calls.length;
    await pass(20_000);
    expect(mesh.continueHere).toHaveBeenCalledTimes(calls);
  });

  it('waits too when the project turns out to be missing only after the press', async () => {
    mesh.moveFacts.mockImplementation(async () => facts());
    mesh.continueHere.mockResolvedValueOnce({ ok: false, failure: { reason: 'project-missing' } }).mockResolvedValueOnce(busy);
    await open(WATCH, HERE);
    await press(/^continue here$/i);
    await press(/continue without project files/i);
    waits();
    await pass(10_000);
    expect(destroy).toHaveBeenCalledWith('t1', { only: 'view' });
    expect(said).not.toHaveBeenCalled();
  });
});

describe('Move to: the project-files question during a reply', () => {
  it('waits, moves by itself, and shows the wait when opened again', async () => {
    mesh.moveFacts.mockImplementation(async () => facts({ targetRefuses: 'project-missing', replyRunning: true }));
    mesh.moveChat.mockResolvedValue(busy);
    const first = await open(undefined, DESK);
    await press(/continue without project files/i);
    waits();
    await press(/^ok$/i);
    first.unmount();
    const again = await open(undefined, DESK);
    waits();
    again.unmount();
    mesh.moveChat.mockResolvedValue({ ok: true, chatId: 'claude-code:c' });
    await pass(10_000);
    expect(mesh.moveChat).toHaveBeenLastCalledWith(expect.objectContaining({ to: 'bb', talk: true }));
    expect(mesh.openChat).toHaveBeenCalled();
  });
});

describe('a waiting move whose own tab ends part-way', () => {
  it('still opens the chat where it went (the app drops the wait when the tab goes)', async () => {
    mesh.moveFacts.mockImplementation(async () => facts({ replyRunning: true }));
    mesh.moveChat.mockImplementation(async () => { cancelPending('t1'); return { ok: true, chatId: 'claude-code:c' }; });
    await open(undefined, DESK);
    await press(/^move to desktop$/i);
    await pass(10_000);
    expect(mesh.openChat).toHaveBeenCalled();
    expect(mesh.cancelMove).not.toHaveBeenCalledWith(expect.not.objectContaining({ look: true }));
  });
});

describe('the model question during a reply', () => {
  it('a picked model is kept for the tries that follow, so it is not asked for again', async () => {
    mesh.continueHere
      .mockResolvedValueOnce({ ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } })
      .mockResolvedValue(busy);
    render(<ContinueAsk />);
    act(() => { void continueHereAsking({ chatId: 'claude-code:c', press: 'one' }); });
    await pass();
    fireEvent.click(screen.getByText('Choose a model…')); await pass();
    fireEvent.click(screen.getByText('Haiku')); await pass();
    await press(/^resume$/i);
    await act(async () => { await continueHereAsking({ chatId: 'claude-code:c', press: 'two' }); });
    expect(mesh.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:c', press: 'two', model: 'haiku' });
  });
});

describe('the offline question during a reply (the other device came back)', () => {
  const ask = async () => {
    render(<ContinueAsk />);
    await act(async () => { live({ kind: 'mesh-needs-continue', chatId: 'claude-code:c', sessionId: 't1' }); });
    await pass();
    await press(/continue here/i);
  };

  it('waits, and continues by itself once the reply ends', async () => {
    mesh.continueHere.mockResolvedValueOnce(busy);
    await ask();
    waits();
    await press(/^ok$/i);
    expect(screen.queryByRole('dialog')).toBeNull();
    await pass(10_000);
    expect(mesh.continueHere).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Cancel ends the wait', async () => {
    mesh.continueHere.mockResolvedValue(busy);
    await ask();
    await press(/^cancel$/i);
    await pass(20_000);
    expect(mesh.continueHere).toHaveBeenCalledTimes(1);
  });
});

describe('the free-space card: files copied to the other device while a reply is still being written', () => {
  it('keeps saying the switch waits until the move happens', async () => {
    mesh.moveFacts.mockImplementation(async () => facts({ targetRefuses: 'project-missing' }));
    mesh.fetchProjectFacts.mockResolvedValue({ ok: true, facts: { chat: 'claude-code:c', name: 'proj', needBytes: 1, freeBytes: 10, enough: true, approx: false, holderName: 'Laptop', holderNames: ['Laptop'] } });
    mesh.fetchProject = vi.fn(async (a: { status?: boolean }) => (a.status ? { ok: true, event: { type: 'done', bytesDone: 1, bytesTotal: 1, held: [] } } : { ok: true }));
    mesh.moveChat.mockResolvedValue(busy);
    await open(undefined, DESK);
    await press(/enable sync/i);
    await press(/enable sync and download/i);
    await pass(10_000);
    expect(getCopy('claude-code:c')?.switching).toBe('waiting-move');
    mesh.moveChat.mockResolvedValue({ ok: true, chatId: 'claude-code:c' });
    await pass(10_000);
    expect(mesh.openChat).toHaveBeenCalled();
    expect(getCopy('claude-code:c')?.switching).not.toBe('waiting-move');
  });
});
