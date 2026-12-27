// @vitest-environment jsdom
// A Claude Code chat whose model the other computer cannot run: the model is picked in the app's own list, and the pick goes with whatever is asked next.
// Real windows, real clicks; only the bridge to the engine is a stand-in.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { MoveDialog } from '../src/renderer/components/mesh/MoveChat';
import { SecondVersion } from '../src/renderer/components/mesh/SecondVersion';
import ContinueAsk from '../src/renderer/components/mesh/ContinueAsk';
import { MeshPromptDialog } from '../src/renderer/components/MeshChatBits';
import { continueHereAsking } from '../src/renderer/components/mesh/model-ask';
import { watchWords } from '../src/renderer/components/mesh/mesh-words';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
const DESK = { id: 'bb', name: 'Desktop', isThis: false, online: true } as never;
const HERE = { id: 'aa', name: 'Laptop', isThis: true, online: true } as never;
const facts = (more: object) => ({ ok: true, facts: { chatId: 'claude-code:c', targetName: 'Desktop', chatIsHere: true, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code', ...more } });
let mesh: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  (globalThis as Record<string, unknown>).ResizeObserver = NoopResizeObserver;
  mesh = {
    moveFacts: vi.fn(async () => facts({ targetRefuses: 'model-missing' })),
    moveChat: vi.fn(async () => ({ ok: true, chatId: 'claude-code:c' })),
    openChat: vi.fn(async () => ({ ok: true, sessionId: 'w1' })),
    continueHere: vi.fn(async () => ({ ok: true, sessionId: 's', started: true })),
    fetchProjectFacts: vi.fn(async () => ({ ok: false, failure: { reason: 'error' } })),
    fetchProjectActive: vi.fn(async () => ({ jobs: [] })),
    chats: vi.fn(async () => []),
  };
  (window as unknown as { claude: unknown }).claude = { mesh, session: { destroy: vi.fn() }, on: {}, native: {}, models: {}, providers: { list: async () => [], catalog: async () => [] } };
});
afterEach(cleanup);

const open = (watch: unknown, target: unknown) => render(<ChatProvider><MoveDialog sessionId="t1" watch={watch as never} devices={[HERE, DESK]} target={target as never} onClose={() => {}} /></ChatProvider>);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const press = async (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
/** Open the list and take Haiku. */
async function pickHaiku(): Promise<void> {
  fireEvent.click(screen.getByText('Choose a model…')); await settle();
  fireEvent.click(screen.getByText('Haiku')); await settle();
}

describe('continuing a chat whose computer is off', () => {
  it('says what continuing does at once, while the facts are still being fetched', async () => {
    mesh.moveFacts.mockImplementation(() => new Promise(() => {}));
    open({ version: 'ab12', hostDevice: 'bb', state: 'host-offline' }, HERE); await settle();
    expect(screen.getByText(watchWords.continueOffline('Desktop'))).toBeInTheDocument();
    expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
  });

  it('Continue here works after two seconds even if the facts never arrive', async () => {
    mesh.moveFacts.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      open({ version: 'ab12', hostDevice: 'bb', state: 'host-offline' }, HERE);
      expect(screen.getByRole('button', { name: /^continue here$/i })).toBeDisabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(screen.getByRole('button', { name: /^continue here$/i })).toBeEnabled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^continue here$/i })); await vi.advanceTimersByTimeAsync(10); });
      expect(mesh.continueHere).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('a failed question about the facts leaves Continue here usable', async () => {
    mesh.moveFacts.mockImplementation(async () => { throw new Error('nope'); });
    open({ version: 'ab12', hostDevice: 'bb', state: 'host-offline' }, HERE); await settle();
    expect(screen.getByRole('button', { name: /^continue here$/i })).toBeEnabled();
  });
});

describe('moving a Claude Code chat whose model the other computer cannot run', () => {
  it('moves it on the model picked', async () => {
    open(undefined, DESK); await settle();
    expect(screen.getByRole('button', { name: /^move to desktop$/i })).toBeDisabled();
    await pickHaiku();
    mesh.moveFacts.mockImplementation(async () => facts({}));
    await press(/^move to desktop$/i);
    expect(mesh.moveFacts).toHaveBeenLastCalledWith({ sessionId: 't1', to: 'bb', model: 'haiku' });
    await vi.waitFor(() => expect(mesh.moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: 't1', to: 'bb', model: 'haiku' }));
  });

  it('asks about the project next when that is missing too, and keeps the pick', async () => {
    open(undefined, DESK); await settle();
    await pickHaiku();
    mesh.moveFacts.mockImplementation(async () => facts({ targetRefuses: 'project-missing' }));
    await press(/^move to desktop$/i);
    expect(mesh.moveChat).not.toHaveBeenCalled();
    await press(/continue without project files/i);
    await vi.waitFor(() => expect(mesh.moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: 't1', to: 'bb', model: 'haiku', talk: true }));
  });

  it('brings it to this computer on the model picked', async () => {
    open({ version: 'ab12', hostDevice: 'bb', state: 'live' }, HERE); await settle();
    await pickHaiku();
    await press(/^continue here$/i);
    expect(mesh.continueHere).toHaveBeenCalledWith({ press: expect.any(String), version: 'ab12', model: 'haiku' });
  });

  it('from the Resume list: asked in the app\'s model window, and the chat continues on the pick', async () => {
    mesh.continueHere.mockResolvedValueOnce({ ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } });
    render(<ContinueAsk />);
    let answer: unknown;
    act(() => { void continueHereAsking({ chatId: 'claude-code:c' }).then((r) => { answer = r; }); });
    await settle();
    expect(screen.getByText('Choose a model to resume with')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^resume$/i })).toBeDisabled();
    await pickHaiku();
    await press(/^resume$/i);
    expect(mesh.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:c', model: 'haiku' });
    expect(answer).toMatchObject({ ok: true });
  });

  // the Resume list asks from inside its own "is offline" popup: the model window has to open over it, or nothing in it can be pressed
  it('the model window opens above the popup it was asked from', async () => {
    mesh.continueHere.mockResolvedValueOnce({ ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } });
    render(<><ContinueAsk /><MeshPromptDialog prompt={{ kind: 'offline', fact: { chatId: 'claude-code:c', deviceName: 'Phone' } as never }} onContinue={() => {}} onClose={() => {}} /></>);
    act(() => { void continueHereAsking({ chatId: 'claude-code:c' }); });
    await settle();
    const above = (title: string): number => Number(screen.getByText(title).closest<HTMLElement>('.fixed.inset-0')!.style.zIndex);
    expect(above('Choose a model to resume with')).toBeGreaterThan(above('Phone is offline'));
  });

  it('the other version of a chat: asked for a model when this computer lacks it, and resumed on the pick', async () => {
    const resume = vi.fn(async (_c: string, _v: string, pick?: { model?: string }) => (pick
      ? { ok: true, sessionId: 'n1', resume: { projectSlug: 'p', projectPath: '/p', provider: 'claude', model: pick.model } }
      : { ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } }));
    mesh.resumeSecondVersion = resume;
    const started = vi.fn(); const on = (e: Event) => started((e as CustomEvent).detail.model);
    window.addEventListener('youcoded:resume-here', on);
    try {
      render(<><ContinueAsk /><SecondVersion versions={[{ version: 'ab12' }]} chatId="claude-code:c" provider="claude" id="c" title="t" name="t" /></>);
      fireEvent.click(screen.getByRole('button', { name: /of t$/ })); await settle();
      await press(/resume conversation/i);
      await pickHaiku();
      await press(/^resume$/i);
      expect(resume).toHaveBeenLastCalledWith('claude-code:c', 'ab12', { model: 'haiku' });
      expect(started).toHaveBeenCalledWith('haiku');
    } finally { window.removeEventListener('youcoded:resume-here', on); }
  });
});

describe('Cancel while a chat is on its way', () => {
  const start = async () => {
    mesh.moveFacts.mockImplementation(async () => facts({}));
    mesh.moveChat.mockImplementation(() => new Promise(() => {}));
    const onClose = vi.fn();
    render(<ChatProvider><MoveDialog sessionId="t1" watch={undefined as never} devices={[HERE, DESK]} target={DESK} onClose={onClose} /></ChatProvider>);
    await settle(); await press(/^move to desktop$/i);
    return onClose;
  };

  it('is usable from the first moment, and greys once the hand-over is written', async () => {
    let written = false;
    mesh.cancelMove = vi.fn(async () => ({ ok: true, handedOver: written }));
    await start();
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeEnabled();
    written = true;
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled());
    expect(mesh.cancelMove.mock.calls.every(([r]) => r.look === true)).toBe(true);
  });

  it('once the hand-over is written the popup can be closed, and closing stops nothing', async () => {
    mesh.cancelMove = vi.fn(async () => ({ ok: true, handedOver: true }));
    const onClose = await start();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled());
    await press(/^close /i);
    expect(onClose).toHaveBeenCalled();
    expect(mesh.cancelMove.mock.calls.every(([r]) => r.look === true)).toBe(true);
  });

  it('pressed at once, tells the engine which press to stop', async () => {
    mesh.cancelMove = vi.fn(async () => ({ ok: true, handedOver: false }));
    const onClose = await start();
    await press(/^cancel$/i);
    expect(onClose).toHaveBeenCalled();
    const { press: id } = mesh.moveChat.mock.calls[0][0];
    await vi.waitFor(() => expect(mesh.cancelMove).toHaveBeenCalledWith({ sessionId: 't1', to: 'bb', press: id, look: undefined }));
  });
});
