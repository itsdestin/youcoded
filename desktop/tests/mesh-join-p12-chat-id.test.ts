// A chat id can come from a paired device: one that is not a chat id starts no program.
import { describe, it, expect, vi } from 'vitest';
import * as os from 'os';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => os.tmpdir(), isPackaged: false, on: () => {} } }));

import { SessionManager } from '../src/main/session-manager';

const base = { name: 'x', cwd: os.tmpdir(), skipPermissions: false };

describe('chat ids at the one door that starts programs', () => {
  it.each(['--dangerously-skip-permissions', '../../etc', 'a b', 'x;rm', '.hidden', 'a'.repeat(129)])('refuses %s', (id) => {
    const m = new SessionManager();
    for (const opts of [{ resumeSessionId: id }, { conversationId: id }]) {
      expect(() => m.createSession({ ...base, ...opts })).toThrow('unsafe-chat-id');
    }
    expect(m.listSessions()).toEqual([]);
  });

  it('takes the ids the three kinds of chat really have', () => {
    const m = new SessionManager();
    for (const [provider, id] of [['native', '3f2b8c1e-9a47-4d2b-b6e0-1c5a7f9d2e34'], ['antigravity', '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d']] as const) {
      expect(m.createSession({ ...base, provider, resumeSessionId: id }).id).toBe(id);
    }
  });
});
