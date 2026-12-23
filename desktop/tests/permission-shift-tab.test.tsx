// @vitest-environment jsdom
// Shift+Tab changes the permission mode from the chat, never from inside a popup.
import { it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup, act, fireEvent } from '@testing-library/react';
import { usePermissionCycling } from '../src/renderer/hooks/usePermissionCycling';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import { usePhoneSessionActions } from '../src/renderer/hooks/usePhoneSessionActions';
import { setConnectionMode } from '../src/renderer/platform';
import { resetPendingForTests } from '../src/renderer/state/pending-action';
import { getChatNotice, clearChatNotice } from '../src/renderer/state/chat-notice-store';

// The first-time Skip permissions warning, held open so a card can arrive while it waits.
const held: Array<() => void> = [];
vi.mock('../src/renderer/components/FirstTimeWarning', () => ({
  useFirstTimeGate: () => ({ gate: (fn: () => void) => { held.push(fn); }, dialog: null }),
}));

afterEach(() => {
  cleanup(); delete (window as any).claude;
  setConnectionMode('local'); resetPendingForTests(); clearChatNotice('s'); vi.useRealTimers();
});

const state = { sessions: [], permissionModes: new Map([['s', 'normal']]), nativeModes: new Map(), models: new Map([['s', 'sonnet']]) };
const claudeChat = () => ({ get: () => state, find: () => ({ provider: 'claude' }), has: () => true, dispatch: vi.fn() }) as any;

it('does nothing while a popup is open, and works again once it closes', () => {
  (window as any).claude = { session: { sendInput: vi.fn() } };
  const cycleClaudeNow = vi.fn(() => true);
  const registry = claudeChat();
  const hook = renderHook(({ popup }) => {
    useEscClose(popup, () => {});
    usePermissionCycling({ sessionId: 's', registry, showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow });
  }, { initialProps: { popup: true }, wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  const press = () => { const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); act(() => { window.dispatchEvent(e); }); return e; };

  expect(press().defaultPrevented).toBe(false);
  expect(cycleClaudeNow).not.toHaveBeenCalled();
  hook.rerender({ popup: false });
  press();
  expect(cycleClaudeNow).toHaveBeenCalledTimes(1);
});

it('still works under a small floating card that covers nothing, but not from inside it', () => {
  (window as any).claude = { session: { sendInput: vi.fn() } };
  const cycleClaudeNow = vi.fn(() => true);
  const registry = claudeChat();
  renderHook(() => {
    useEscClose(true, () => {}, { floating: true });
    usePermissionCycling({ sessionId: 's', registry, showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow });
  }, { wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  const press = (on: EventTarget) => act(() => { on.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })); });

  const card = document.body.appendChild(document.createElement('div'));
  card.setAttribute('role', 'dialog');
  press(card.appendChild(document.createElement('button')));
  expect(cycleClaudeNow).not.toHaveBeenCalled();
  press(window);
  expect(cycleClaudeNow).toHaveBeenCalledTimes(1);
  card.remove();
});

// Claude Code's menu is live behind the card, and Shift+Tab is one of its answers ("Yes, and switch to accept edits").
function withChat(registry: any) {
  const showBlockedSend = vi.fn();
  const cycleClaudeNow = vi.fn(() => false);
  const hook = renderHook(() => ({
    dispatch: useChatDispatch(),
    cycle: usePermissionCycling({ sessionId: 's', registry, showBlockedSend, cycleNativeNow: vi.fn(), cycleClaudeNow }),
  }), { wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  const ask = () => act(() => {
    hook.result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's' });
    hook.result.current.dispatch({ type: 'PERMISSION_REQUEST', sessionId: 's', toolName: 'Write', input: {}, requestId: 'r1' });
  });
  return { hook, ask, showBlockedSend, cycleClaudeNow };
}

it('never answers a waiting approval card, from the key or from the chip', () => {
  const sendInput = vi.fn();
  (window as any).claude = { session: { sendInput } };
  const registry = claudeChat();
  const { hook, ask, showBlockedSend, cycleClaudeNow } = withChat(registry);
  ask();
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })); });
  act(() => { hook.result.current.cycle.cyclePermission(); });
  expect(sendInput).not.toHaveBeenCalled();
  expect(cycleClaudeNow).not.toHaveBeenCalled();
  expect(registry.dispatch).not.toHaveBeenCalled();
  expect(showBlockedSend).toHaveBeenCalledTimes(2);
});

it('checks again when the Skip permissions warning is confirmed after a card arrived', () => {
  const sendInput = vi.fn();
  (window as any).claude = { session: { sendInput } };
  held.length = 0;
  const plan = { ...state, permissionModes: new Map([['s', 'plan']]) };
  const registry = { get: () => plan, find: () => ({ provider: 'claude', skipPermissions: true }), has: () => true, dispatch: vi.fn() } as any;
  const { hook, ask, showBlockedSend } = withChat(registry);
  act(() => { hook.result.current.cycle.cyclePermission(); });
  expect(held).toHaveLength(1);
  ask();
  act(() => { held[0](); });
  expect(sendInput).not.toHaveBeenCalled();
  expect(registry.dispatch).not.toHaveBeenCalled();
  expect(showBlockedSend).toHaveBeenCalledTimes(1);
});

it('a phone\'s "Try again" on an unconfirmed mode change never answers a card that arrived since', async () => {
  vi.useFakeTimers();
  setConnectionMode('remote');
  const sendInput = vi.fn();
  (window as any).claude = { session: { sendInput, canSend: () => true } };
  const registry = claudeChat();
  const showBlockedSend = vi.fn();
  const hook = renderHook(() => {
    const phone = usePhoneSessionActions({ sessionId: 's', sessions: [], setSessionId: vi.fn(), removeSessionLocally: vi.fn(), registry, refill: async () => {} });
    return {
      dispatch: useChatDispatch(),
      cycle: usePermissionCycling({ sessionId: 's', registry, showBlockedSend, cycleNativeNow: phone.cycleNativeNow, cycleClaudeNow: phone.cycleClaudeNow }),
    };
  }, { wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  act(() => { hook.result.current.cycle.cyclePermission(); });
  expect(sendInput).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  const retry = getChatNotice('s')!.actions![0];
  expect(retry.label).toBe('Try again');
  act(() => {
    hook.result.current.dispatch({ type: 'SESSION_INIT', sessionId: 's' });
    hook.result.current.dispatch({ type: 'PERMISSION_REQUEST', sessionId: 's', toolName: 'Write', input: {}, requestId: 'r1' });
  });
  act(() => { retry.onClick(); });
  expect(sendInput).toHaveBeenCalledTimes(1);
  expect(showBlockedSend).toHaveBeenCalledTimes(1);
});

it('leaves the key to a focused button, which is how a keyboard goes back one', () => {
  (window as any).claude = { session: { sendInput: vi.fn() } };
  const cycleClaudeNow = vi.fn(() => true);
  const registry = claudeChat();
  renderHook(() => usePermissionCycling({ sessionId: 's', registry, showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow }),
    { wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  const press = (on: EventTarget) => { const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); act(() => { on.dispatchEvent(e); }); return e; };
  const button = document.body.appendChild(document.createElement('button'));
  expect(press(button).defaultPrevented).toBe(false);
  expect(cycleClaudeNow).not.toHaveBeenCalled();
  expect(press(document.body).defaultPrevented).toBe(true);
  expect(cycleClaudeNow).toHaveBeenCalledTimes(1);
  button.remove();
});

it('keeps the key for the mode after a mouse click leaves focus on a button, until Tab moves the focus', () => {
  (window as any).claude = { session: { sendInput: vi.fn() } };
  const cycleClaudeNow = vi.fn(() => true);
  const registry = claudeChat();
  renderHook(() => usePermissionCycling({ sessionId: 's', registry, showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow }),
    { wrapper: ({ children }) => <EscCloseProvider><ChatProvider>{children}</ChatProvider></EscCloseProvider> });
  const press = (on: EventTarget) => { const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); act(() => { on.dispatchEvent(e); }); return e; };
  const first = document.body.appendChild(document.createElement('button'));
  const second = document.body.appendChild(document.createElement('button'));
  first.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  act(() => { first.focus(); });
  expect(press(first).defaultPrevented).toBe(true);
  expect(press(first).defaultPrevented).toBe(true);
  expect(cycleClaudeNow).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(first, { key: 'Tab' });
  act(() => { second.focus(); });
  expect(press(second).defaultPrevented).toBe(false);
  expect(cycleClaudeNow).toHaveBeenCalledTimes(2);
  first.remove(); second.remove();
});
