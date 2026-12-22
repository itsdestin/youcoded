// @vitest-environment jsdom
// Shift+Tab changes the permission mode from the chat, never from inside a popup.
import { it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup, act } from '@testing-library/react';
import { usePermissionCycling } from '../src/renderer/hooks/usePermissionCycling';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { ChatProvider } from '../src/renderer/state/chat-context';

afterEach(() => { cleanup(); delete (window as any).claude; });

it('does nothing while a popup is open, and works again once it closes', () => {
  (window as any).claude = { session: { sendInput: vi.fn() } };
  const cycleClaudeNow = vi.fn(() => true);
  const registry = { find: () => ({ provider: 'claude' }), dispatch: vi.fn() } as any;
  const hook = renderHook(({ popup }) => {
    useEscClose(popup, () => {});
    usePermissionCycling({ sessionId: 's', registry, currentModel: 'sonnet', canBypass: false, currentPermissionMode: 'normal', currentNativeMode: 'unknown', showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow });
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
  const registry = { find: () => ({ provider: 'claude' }), dispatch: vi.fn() } as any;
  renderHook(() => {
    useEscClose(true, () => {}, { floating: true });
    usePermissionCycling({ sessionId: 's', registry, currentModel: 'sonnet', canBypass: false, currentPermissionMode: 'normal', currentNativeMode: 'unknown', showBlockedSend: vi.fn(), cycleNativeNow: vi.fn(), cycleClaudeNow });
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
