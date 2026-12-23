// @vitest-environment jsdom
/** A buddy button whose screen lives in the main window: main forwards the request, the app opens that screen. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { useBuddyShow } from '../src/renderer/hooks/useBuddyShow';
import { takeOpenRouterKeyRequest } from '../src/renderer/openrouter-key-request';
import { takeAssistantEditRequest } from '../src/renderer/components/open-assistants';
import { buddyChannels, bindBuddy } from '../src/main/ipc/buddy';

afterEach(cleanup);

describe('buddy:open-main', () => {
  const channel: any = buddyChannels.find((c: any) => c.name === 'buddy:open-main');
  function mainWindow() {
    const send = vi.fn();
    bindBuddy({
      buddyManager: { getViewedSession: () => 's2' } as any,
      getMainWindow: () => ({ isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {}, webContents: { send } }) as any,
    });
    return send;
  }

  it('switches to the buddy\'s chat first, then asks for the screen', () => {
    const send = mainWindow();
    channel.handler({ show: 'model' });
    expect(send.mock.calls).toEqual([
      ['session:focus-request', 's2'],
      ['ui:action:received', { type: '_BUDDY_SHOW', show: 'model', keyBox: false, sessionId: 's2' }],
    ]);
  });

  it('passes a request for the terminal on to the app', () => {
    const send = mainWindow();
    channel.handler({ show: 'terminal' });
    expect(send.mock.calls[1]).toEqual(['ui:action:received', { type: '_BUDDY_SHOW', show: 'terminal', keyBox: false, sessionId: 's2' }]);
  });

  it('passes a request for Local models on to the app', () => {
    const send = mainWindow();
    channel.handler({ show: 'local-models' });
    expect(send.mock.calls[1]).toEqual(['ui:action:received', { type: '_BUDDY_SHOW', show: 'local-models', keyBox: false, sessionId: 's2' }]);
  });

  it('brings forward the window that owns the chat for a screen about that chat', () => {
    const main = mainWindow();
    const owner = vi.fn();
    bindBuddy({ ownerWindow: (id: string) => (id === 's2' ? { isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {}, webContents: { send: owner } } as any : null) });
    channel.handler({ show: 'model' });
    expect(main).not.toHaveBeenCalled();
    expect(owner.mock.calls[1]).toEqual(['ui:action:received', { type: '_BUDDY_SHOW', show: 'model', keyBox: false, sessionId: 's2' }]);
    // The past-chats list is the main window's.
    channel.handler({ show: 'resume' });
    expect(main.mock.calls[1]).toEqual(['ui:action:received', { type: '_BUDDY_SHOW', show: 'resume', keyBox: false, sessionId: 's2' }]);
    bindBuddy({ ownerWindow: () => null });
  });

  it('passes on which assistant was to be edited', () => {
    const send = mainWindow();
    channel.handler({ show: 'assistants', assistant: 'Tutor' });
    expect(send.mock.calls[1]).toEqual(['ui:action:received', { type: '_BUDDY_SHOW', show: 'assistants', keyBox: false, assistant: 'Tutor', sessionId: 's2' }]);
  });

  it('ignores a screen it does not know', () => {
    const send = mainWindow();
    channel.handler({ show: 'anything' });
    expect(send.mock.calls).toEqual([['session:focus-request', 's2']]);
  });
});

describe('the app opening what the buddy asked for', () => {
  function app() {
    const open = { resume: vi.fn(), model: vi.fn(), providers: vi.fn(), terminal: vi.fn() };
    window.addEventListener('youcoded:open-model-providers', open.providers);
    const view = renderHook(() => {
      const [sessionId, setSessionId] = useState('s1');
      // App closes the model picker on every chat switch; the request must land after that.
      const [picker, setPicker] = useState(false);
      useEffect(() => { setPicker(false); }, [sessionId]);
      const ask = useBuddyShow({ sessionId, has: (id) => id === 's1' || id === 's2', openResume: open.resume, openModelPicker: () => { open.model(); setPicker(true); }, openTerminal: open.terminal });
      return { ask, setSessionId, picker };
    });
    return { open, view, off: () => window.removeEventListener('youcoded:open-model-providers', open.providers) };
  }

  it('opens the past-chats list', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'resume', sessionId: 's1' }); });
    expect(open.resume).toHaveBeenCalledTimes(1);
    off();
  });

  it('opens the model picker for the buddy\'s chat once the app has switched to it', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'model', sessionId: 's2' }); });
    expect(open.model).not.toHaveBeenCalled();
    act(() => { view.result.current.setSessionId('s2'); });
    expect(view.result.current.picker).toBe(true);
    expect(open.model).toHaveBeenCalledTimes(1);
    off();
  });

  it('does not open a model picker for a chat another window owns', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'model', sessionId: 'elsewhere' }); });
    expect(open.model).not.toHaveBeenCalled();
    off();
  });

  it('opens terminal view for the buddy\'s chat once the app has switched to it', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'terminal', sessionId: 's2' }); });
    expect(open.terminal).not.toHaveBeenCalled();
    act(() => { view.result.current.setSessionId('s2'); });
    expect(open.terminal).toHaveBeenCalledWith('s2');
    off();
  });

  it('opens Local models when the free choice was the button', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'local-models', sessionId: 's1' }); });
    expect((open.providers.mock.calls[0][0] as CustomEvent).detail).toEqual({ page: 'local' });
    off();
  });

  it('opens the named assistant\'s form, not only the list', () => {
    const { view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'assistants', assistant: 'Tutor', sessionId: 's1' }); });
    expect(takeAssistantEditRequest()).toBe('Tutor');
    off();
  });

  it('opens Model Providers, with the key box when that was the button', () => {
    const { open, view, off } = app();
    act(() => { view.result.current.ask({ type: '_BUDDY_SHOW', show: 'providers', keyBox: true, sessionId: 's1' }); });
    expect(open.providers).toHaveBeenCalledTimes(1);
    expect(takeOpenRouterKeyRequest()).toBe(true);
    off();
  });
});
