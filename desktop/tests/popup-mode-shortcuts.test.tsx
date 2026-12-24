// @vitest-environment jsdom
// Shift+Tab (permission mode) and Shift+Space (model) belong to the chat. With a popup open they belong to the
// popup: moving focus backwards or pressing a button must not change the hidden chat.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { usePermissionCycling } from '../src/renderer/hooks/usePermissionCycling';
import { useModelSwitching } from '../src/renderer/hooks/useModelSwitching';

vi.mock('../src/renderer/state/chat-context', () => ({ useChatStore: () => ({ getState: () => new Map() }) }));
vi.mock('../src/renderer/state/pty-input-gate', () => ({ sendBlock: () => null }));
vi.mock('../src/renderer/components/FirstTimeWarning', () => ({ useFirstTimeGate: () => ({ gate: (run: () => void) => run(), dialog: null }) }));
vi.mock('../src/renderer/hooks/useAgyModeCycle', () => ({ useAgyModeCycle: () => ({ cycle: vi.fn(), gate: vi.fn(), dialog: null }) }));
vi.mock('../src/renderer/hooks/useActiveSessionModel', () => ({ useActiveSessionModel: () => null }));

const sendInput = vi.fn();
const send = vi.fn(() => true);
const registry: any = { find: () => ({ provider: 'claude' }), dispatch: vi.fn(),
  get: () => ({ sessions: [], moved: new Set(), permissionModes: new Map(), nativeModes: new Map(), models: new Map() }) };

function Chat() {
  usePermissionCycling({ sessionId: 's', registry, currentModel: 'sonnet', canBypass: false, currentPermissionMode: 'normal',
    currentNativeMode: 'unknown', showBlockedSend: vi.fn(), cycleNativeNow: () => false, cycleClaudeNow: () => false } as any);
  useModelSwitching({ sessionId: 's', sessions: [{ id: 's', provider: 'claude' }], sessionModels: new Map(), currentModel: 'sonnet',
    registry, guardedPtySend: send });
  return null;
}
function Popup() {
  useEscClose(true, () => {});
  return <button>In the popup</button>;
}

afterEach(() => { cleanup(); vi.clearAllMocks(); delete (window as any).claude; });

function press(popup: boolean) {
  (window as any).claude = { session: { sendInput }, model: { setPreference: vi.fn() }, on: {}, off: () => {} };
  const view = render(<EscCloseProvider><Chat />{popup && <Popup />}</EscCloseProvider>);
  const target = popup ? view.getByRole('button') : document.body;
  // fireEvent returns false when the key was taken (preventDefault).
  return [fireEvent.keyDown(target, { key: 'Tab', shiftKey: true }), fireEvent.keyDown(target, { key: ' ', shiftKey: true })];
}

describe('the chat mode shortcuts', () => {
  it('act on the chat when nothing is over it', () => {
    expect(press(false)).toEqual([false, false]);
    expect(sendInput).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leave the key to an open popup', () => {
    expect(press(true)).toEqual([true, true]);
    expect(sendInput).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
