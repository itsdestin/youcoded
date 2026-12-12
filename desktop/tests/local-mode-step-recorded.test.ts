// A Shift+Tab typed in this device's own window is read back off the screen once it settles, so this device's record of the chat's mode (which the status push sends to watchers) follows plain "Normal", which draws no footer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel } from '../src/main/ipc/channel-table';
import { bindSessionOps } from '../src/main/ipc/session';
afterEach(() => bindSessionOps(null));

function bind(block: unknown = null) {
  const noteModeStepped = vi.fn();
  bindSessionOps({
    sessionManager: { sendInput: () => true },
    liveFacts: { noteInput: vi.fn(), noteModeStepped },
    screens: { noteInput: vi.fn(), queueInputBlock: () => block, visibleScreen: () => 'SCREEN' },
  } as any);
  return noteModeStepped;
}
describe('typing Shift+Tab in this device\'s own window', () => {
  it('has the mode read off the screen once it settles', () => {
    const noted = bind();
    findChannel('session:input')!.handler({ sessionId: 's', text: '\x1b[Z' }, {} as any);
    expect(noted).toHaveBeenCalledTimes(1);
    expect(noted.mock.calls[0][1]()).toEqual({ covered: false, screen: 'SCREEN' });
  });
  it('reads nothing while a question holds the screen', () => {
    const noted = bind({ kind: 'x' });
    findChannel('session:input')!.handler({ sessionId: 's', text: '\x1b[Z' }, {} as any);
    expect(noted.mock.calls[0][1]()).toEqual({ covered: true, screen: null });
  });
  it('is not triggered by any other typing', () => {
    const noted = bind();
    findChannel('session:input')!.handler({ sessionId: 's', text: 'hello' }, {} as any);
    expect(noted).not.toHaveBeenCalled();
  });
});
