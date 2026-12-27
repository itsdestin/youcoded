// A chat that came back to a device under a FRESH conversation id (placed beside an older file) must still be found as the same chat by the app seam, and the app must never start a second process on a conversation its
// own window is already resuming. (Live bug 2026-12-10: the watcher was told "gone" for ever, a close could not name its chat, and an on-demand start could have forked the conversation.)
import { afterEach, describe, expect, it } from 'vitest';
import { bindMeshHost, meshHost, registerChatAliases } from '../../src/main/mesh/watch/app-bridge';
import { makeMoveHost } from '../../src/main/mesh-move-host';

afterEach(() => bindMeshHost(null));
const ORIGINAL = 'claude-code:aaaa1111'; const PLACED = 'bbbb2222';

describe('chat aliases at the app seam', () => {
  it('finds the session of a chat by the placed conversation id, and the chat of that session', () => {
    const pairs = new Map([['desk-1', PLACED]]);
    bindMeshHost({ sessionIdForChat: (c: string) => { for (const [d, k] of pairs) if (`claude-code:${k}` === c) return d; return null; }, chatIdForSession: (s: string) => (pairs.has(s) ? `claude-code:${pairs.get(s)}` : null), call: async () => null, open: async () => null } as never);
    expect(meshHost()!.sessionIdForChat(ORIGINAL)).toBeNull();   // no alias known: the old behaviour
    const off = registerChatAliases({ chatOfConversation: (id) => (id === PLACED ? ORIGINAL : null), conversationOf: (c) => (c === ORIGINAL ? PLACED : null) });
    expect(meshHost()!.sessionIdForChat(ORIGINAL)).toBe('desk-1');
    expect(meshHost()!.chatIdForSession('desk-1')).toBe(ORIGINAL);
    off();
    expect(meshHost()!.chatIdForSession('desk-1')).toBe(`claude-code:${PLACED}`);
  });
  it('does not start a second session while this device\'s own window is already resuming the conversation', async () => {
    let created = 0;
    const app = makeMoveHost({ busy: () => ({ reply: false, waiting: false }), destroySession: async () => true, ownerOf: () => null, createSession: async () => { created++; }, providerOf: () => null, modelsFor: async () => ({ native: [], claude: [] }) as never, claudeSignIn: async () => 'signed-in', startingFor: (id) => id === PLACED, newChatWaitMs: 100 });
    const start = () => app.startSession({ chat: ORIGINAL, cwd: '/tmp', runtime: 'claude-code', model: null, provider: null, sessionId: PLACED });
    expect(await start()).toBe(false);   // the window's start never came up: said, not claimed as started
    setTimeout(() => bindMeshHost({ sessionIdForChat: () => 'desk-1' } as never), 0);
    expect(await start()).toBe(true);    // the window's start is this start
    expect(created).toBe(0);
  });
});
