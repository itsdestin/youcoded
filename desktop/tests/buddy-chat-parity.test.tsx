// @vitest-environment jsdom
/** The buddy is a small version of the main chat: what its message box, list and queue do must match. */
import { openTerminalView } from '../src/renderer/utils/open-terminal-view';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

const seen = vi.hoisted(() => ({ chat: null as any, strip: null as any }));
vi.mock('../src/renderer/components/ChatView', () => ({ default: (p: any) => { seen.chat = p; return <div />; } }));
vi.mock('../src/renderer/components/SessionStrip', () => ({ default: (p: any) => { seen.strip = p; return <div />; } }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { getFloatingNotices, resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { requestOpenRouterKeyBox } from '../src/renderer/openrouter-key-request';
import { CLOSE_PROMPT_SUPPRESS_KEY } from '../src/renderer/components/CloseSessionPrompt';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { showOtherAgents } from '../src/renderer/components/linked-agents-nav';
import { OPEN_ASSISTANTS_EVENT, requestAssistantEdit } from '../src/renderer/components/open-assistants';

let send: ReturnType<typeof vi.fn>;
let sendInput: ReturnType<typeof vi.fn>;

beforeEach(() => {
  seen.chat = null; seen.strip = null;
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  send = vi.fn().mockResolvedValue({ status: 'sent' });
  sendInput = vi.fn();
  resetFloatingNotices();
});
afterEach(cleanup);

function claudeStub(session: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  (window as any).claude = {
    detach: { getDirectory: async () => ({ windows: [{ sessions: [{ id: 's1', name: 'One', ...session }] }] }), onDirectoryUpdated: () => () => {} },
    buddy: { getViewedSession: async () => 's1', setSession: vi.fn(), openMain: vi.fn() },
    native: { supported: true, send },
    session: { sendInput, destroy: vi.fn(), queue: { action: vi.fn().mockResolvedValue({ status: 'unavailable' }) } },
    skills: { list: async () => [], getFavorites: async () => [], getChips: async () => [], getCuratedDefaults: async () => [] },
    ...extra,
  };
}

async function openBuddy() {
  const view = render(<ChatProvider><SkillProvider><BuddyChat /></SkillProvider></ChatProvider>);
  await vi.waitFor(() => expect(seen.chat?.provider ?? seen.chat).toBeTruthy());
  await act(async () => {});
  return view;
}

async function typeAndSend(text: string) {
  const box = screen.getByRole('textbox');
  fireEvent.change(box, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
}

describe('sending from the buddy', () => {
  it('a YouCoded-model chat sends down the native channel, never into a terminal', async () => {
    claudeStub({ provider: 'native' });
    await openBuddy();
    await typeAndSend('hello there');
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0][0]).toBe('s1');
    expect(sendInput).not.toHaveBeenCalled();
  });
});

describe('a refused send in the buddy', () => {
  it('says why, and keeps the words', async () => {
    claudeStub({ provider: 'native' });
    (window as any).claude.session.canSend = () => false;
    await openBuddy();
    await typeAndSend('hello there');
    expect(getFloatingNotices().routine?.message).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('hello there');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('a queued message in the buddy', () => {
  it('can be cancelled, edited back into the box, and sent now, as in the main chat', async () => {
    claudeStub({ provider: 'native' });
    const queueRemove = vi.fn().mockResolvedValue(true);
    const queueSendNow = vi.fn().mockResolvedValue(true);
    Object.assign((window as any).claude.native, { queueRemove, queueSendNow });
    await openBuddy();

    await act(async () => { await seen.chat.onCancelQueued('s1', 'q1'); });
    expect(queueRemove).toHaveBeenCalledWith('s1', 'q1');

    await act(async () => { await seen.chat.onEditQueued('s1', 'q2', 'words waiting in line'); });
    expect(queueRemove).toHaveBeenCalledWith('s1', 'q2');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('words waiting in line');

    await act(async () => { await seen.chat.onSendQueuedNow('s1', 'q3'); });
    expect(queueSendNow).toHaveBeenCalledWith('s1', 'q3');
  });
});

describe('"Edit <assistant>" in the buddy', () => {
  it('tells the main window which assistant', async () => {
    claudeStub({ provider: 'native' });
    await openBuddy();
    act(() => { requestAssistantEdit('Tutor'); window.dispatchEvent(new CustomEvent(OPEN_ASSISTANTS_EVENT)); });
    expect((window as any).claude.buddy.openMain).toHaveBeenLastCalledWith({ show: 'assistants', assistant: 'Tutor' });
  });
});

describe('buddy buttons whose screen is in the main window', () => {
  it('ask the main window to open that screen', async () => {
    claudeStub({ provider: 'native' });
    await openBuddy();
    const openMain = (window as any).claude.buddy.openMain as ReturnType<typeof vi.fn>;
    act(() => { seen.strip.onOpenResumeBrowser(); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'resume' });
    await typeAndSend('/resume');
    expect(openMain).toHaveBeenLastCalledWith({ show: 'resume' });
    act(() => { seen.chat.onSwitchProviders(); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'model' });
    await typeAndSend('/model');
    expect(openMain).toHaveBeenLastCalledWith({ show: 'model' });
    act(() => { seen.chat.onOpenProviderSettings(); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'providers', keyBox: false });
    // An error card's "Paste a new key" asks for the key box first; the request must cross to the main window.
    act(() => { requestOpenRouterKeyBox(); seen.chat.onOpenProviderSettings(); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'providers', keyBox: true });
    openMain.mockClear();
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }); // "Manage models…"
    expect(openMain).toHaveBeenLastCalledWith({ show: 'providers', keyBox: false });
    // "Free, on this computer" lands on Local models, not Cloud providers.
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:open-model-providers', { detail: { page: 'local' } })); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'local-models' });
    openMain.mockClear();
    act(() => { seen.chat.onOpenProviderSettings('local'); }); // an error card's local-models button
    expect(openMain).toHaveBeenLastCalledWith({ show: 'local-models' });
    act(() => { openTerminalView('s1'); }); // a card's "Open terminal view"
    expect(openMain).toHaveBeenLastCalledWith({ show: 'terminal' });
    // A hire card's "Choose specialist models", and the model list's "Set up" for another agent.
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:open-specialist-settings')); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'specialists' });
    act(() => { showOtherAgents(); });
    expect(openMain).toHaveBeenLastCalledWith({ show: 'agents' });
  });
});

describe('closing a chat from the buddy', () => {
  const destroy = () => (window as any).claude.session.destroy as ReturnType<typeof vi.fn>;

  it('asks first, as the main window does', async () => {
    claudeStub({ provider: 'native' });
    Object.assign((window as any).claude.session, { getMeta: async () => ({ supported: true, tags: [], note: '' }) });
    await openBuddy();
    act(() => { seen.strip.onCloseSession('s1'); });
    expect(destroy()).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close session' })); });
    expect(destroy()).toHaveBeenCalledWith('s1');
  });

  it('closes at once after "Don\'t show again"', async () => {
    claudeStub({ provider: 'native' });
    window.localStorage.setItem(CLOSE_PROMPT_SUPPRESS_KEY, '1');
    await openBuddy();
    act(() => { seen.strip.onCloseSession('s1'); });
    expect(destroy()).toHaveBeenCalledWith('s1');
  });
});
