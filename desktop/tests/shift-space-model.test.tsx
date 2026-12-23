// @vitest-environment jsdom
// Shift+Space switches the model from the chat, never from behind a popup, once per press.
import { it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup, fireEvent } from '@testing-library/react';
import { useModelSwitching } from '../src/renderer/hooks/useModelSwitching';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';

afterEach(() => { cleanup(); document.body.innerHTML = ''; delete (window as any).claude; });

it('ignores popups, dialogs and key repeat', () => {
  (window as any).claude = { on: { transcriptEvent: () => null }, off: () => {}, model: { setPreference: vi.fn() } };
  const guardedPtySend = vi.fn(() => true);
  const sessions = [{ id: 'a', provider: 'claude' }];
  const sessionModels = new Map();
  const registry = { dispatch: vi.fn(), get: () => ({ moved: new Set() }) } as any;
  const hook = renderHook(({ popup }) => {
    useEscClose(popup, () => {});
    useModelSwitching({ sessionId: 'a', sessions, sessionModels, currentModel: 'sonnet', registry, guardedPtySend });
  }, { initialProps: { popup: true }, wrapper: ({ children }) => <EscCloseProvider>{children}</EscCloseProvider> });
  const space = (on: Element, extra: KeyboardEventInit = {}) => fireEvent.keyDown(on, { key: ' ', shiftKey: true, ...extra });
  const release = () => fireEvent.keyUp(document.body, { key: ' ' });

  space(document.body);
  release();
  expect(guardedPtySend).not.toHaveBeenCalled();

  hook.rerender({ popup: false });
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('role', 'dialog');
  space(dialog.appendChild(document.createElement('button')));
  release();
  expect(guardedPtySend).not.toHaveBeenCalled();

  // Held down: the repeats, marked or (as Linux can leave them) unmarked, switch nothing more.
  space(document.body);
  space(document.body, { repeat: true });
  space(document.body);
  expect(guardedPtySend).toHaveBeenCalledTimes(1);
  release();
  space(document.body);
  expect(guardedPtySend).toHaveBeenCalledTimes(2);
});
