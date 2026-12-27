// A chat still asking "Trust this folder?" when the app ends it was not refused by the person, so it must not count as closed.
import { describe, it, expect, vi } from 'vitest';
import os from 'os';
import { SessionManager } from '../src/main/session-manager';
import { createTrustDeclined } from '../src/main/trust-declined';

const mockWorker = { send: vi.fn(), on: vi.fn(), off: vi.fn(), disconnect: vi.fn(), kill: vi.fn(), stderr: { on: vi.fn() } };
vi.mock('child_process', () => ({ fork: vi.fn(() => mockWorker), spawn: vi.fn(() => mockWorker) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => os.tmpdir()) } }));

describe('the app ending a chat on an unanswered trust question', () => {
  it('says so before the exit, so the exit is not read as "No, exit"', () => {
    const manager = new SessionManager();
    const trust = createTrustDeclined();
    manager.on('session-destroying', (id: string) => trust.started(id));
    const refused: boolean[] = [];
    manager.on('session-exit', (id: string) => refused.push(trust.ended(id)));
    const info = manager.createSession({ name: 'p', cwd: os.tmpdir(), skipPermissions: false, provider: 'claude' });
    trust.asked(info.id);
    manager.destroySession(info.id);
    expect(refused).toEqual([false]);
  });
});
