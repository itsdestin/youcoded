// Closing a chat (the session dropdown / tab X) on ANY device closes it on every device (Destin, after the built-screens review: "simply entering the session dropdown and closing a
// conversation should move it out of active sessions on every device"). Quitting, sleeping, a crash or a move must NOT do this.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';
import { makeMoveHost } from '../../src/main/mesh-move-host';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

afterEach(async () => { bindRemoteChats(null); bindMeshHost(null); setActiveMeshUi(null); (await import('../../src/main/ipc/session')).bindSessionOps(null); });

async function closeVia(sessionId: string): Promise<boolean> {
  const { findChannel } = await import('../../src/main/ipc/channel-table');
  return (findChannel(IPC.SESSION_DESTROY)!.handler as (p: unknown, c: unknown) => Promise<boolean>)({ sessionId }, { door: 'desktop' });
}
const fakeUi = () => ({ closed: [] as string[], chatOfVersion: (v: string) => (v === 'chat-1' ? 'claude-code:c1' : null), userClosedChat: async function (this: { closed: string[] }, c: string) { this.closed.push(c); } });

describe('1. closed on the device the chat runs on', () => {
  it('writes the closed mark for that chat AFTER running the app\'s own teardown, so every other device hears it', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: (id: string) => (id === 's1' ? 'claude-code:c1' : null) } as never);
    const order: string[] = [];
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => { order.push('teardown'); return true; } } as never);
    expect(await closeVia('s1')).toBe(true);
    expect(order).toEqual(['teardown']);
    expect(ui.closed).toEqual(['claude-code:c1']);
  });
  it('a session the Mesh does not know (a plain terminal) writes nothing', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: () => null } as never);
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => true } as never);
    await closeVia('term');
    expect(ui.closed).toEqual([]);
  });
});

describe('2. closed on a device that only watches the chat', () => {
  it('closes the tab and writes the closed mark for the chat the watched version belongs to (the device running it then closes it too)', async () => {
    const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const sent: Array<{ channel: string }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push({ channel }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    bindRemoteChats(rc);
    const showing = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle(); await showing;
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => { throw new Error('a watching tab must not run the local teardown'); } } as never);
    expect(await closeVia('host-session-1')).toBe(true);
    expect(rc.owns('host-session-1')).toBe(false);
    expect(ui.closed).toEqual(['claude-code:c1']);
  });
  it('another device\'s "closed" closes this device\'s tab the normal way, and a chat with no tab here is left alone', async () => {
    const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const sent: Array<{ channel: string }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push({ channel }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
    const showing = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle(); await showing;
    rc.closeChat('claude-code:other'); expect(rc.owns('host-session-1')).toBe(true);
    rc.closeChat('claude-code:host-session-1');
    expect(rc.owns('host-session-1')).toBe(false);
    expect(sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(true);
  });
});

describe('the device the chat runs on, told that it was closed elsewhere', () => {
  it('runs the same teardown the chat\'s own X runs, and forgets the chat for Welcome back', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    const app = makeMeshHostApp({ isLive: () => true, providerOf: () => undefined, claudeIdOf: () => 'c1', claudePairs: () => [['desk-1', 'c1']], runtime: () => null, broadcast: () => undefined,
      destroySession: async (id) => { destroyed.push(id); return true; }, forgetWelcomeBack: (id) => { forgot.push(id); } });
    await app.closeChat!('claude-code:c1');
    expect(destroyed).toEqual(['desk-1']);
    expect(forgot).toEqual(['c1']);
  });
  it('4. a device that was OFF (no live session now) only forgets the chat for Welcome back, so it is not offered as open when the device is back', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    const app = makeMeshHostApp({ isLive: () => false, providerOf: () => undefined, claudeIdOf: () => undefined, claudePairs: () => [], runtime: () => null, broadcast: () => undefined,
      destroySession: async (id) => { destroyed.push(id); return true; }, forgetWelcomeBack: (id) => { forgot.push(id); } });
    await app.closeChat!('claude-code:c1');
    expect(destroyed).toEqual([]);
    expect(forgot).toEqual(['c1']);
  });
});

describe('3. only a deliberate close travels', () => {
  it('a chat MOVED to another device ends its session without writing the closed mark (move uses the teardown directly, not the close button\'s path)', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ sessionIdForChat: () => 's1', chatIdForSession: () => 'claude-code:c1' } as never);
    const destroyed: string[] = [];
    const host = makeMoveHost({ busy: () => ({ reply: false, waiting: false }), destroySession: async (id: string) => { destroyed.push(id); return true; }, ownerOf: () => 1, createSession: vi.fn(), providerOf: () => null, modelsFor: vi.fn(), claudeSignIn: async () => 'signed-in' } as never);
    await host.endSession('claude-code:c1');
    expect(destroyed).toEqual(['s1']);
    expect(ui.closed).toEqual([]);
  });
  it('a device that went away (quit, asleep, crashed) leaves the tab with its strip: no lookup says "closed", so nothing closes it', async () => {
    const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
    host.chat.hosted.set('chat-1', 'claim-1');
    const baseOpen = host.chat.open.bind(host.chat);
    host.chat.open = async (v: string) => { const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1' } }; };
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7, chatEnded: async () => null, reopen: async () => ({ ok: false, reason: 'device-offline' }), repointTries: 1, repointWaitMs: 1, repointSlowTries: 0 });
    bindRemoteChats(rc);
    const proxy = watcher.watching.client.watch(host.hex, 'chat-1');
    const showing = rc.show(proxy, {}); await settle(); await showing;
    (proxy as any).set('gone'); for (let i = 0; i < 3; i++) await settle();
    expect(rc.owns('host-session-1')).toBe(true);
  });
  it('the service acts on a "closed" mark only when it turns true, and a chat opened again takes the mark off (source pin)', async () => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../../src/main/mesh/service.ts'), 'utf8');
    expect(src).toMatch(/if \(closed && !wasClosed\) \{\s*await meshHost\(\)\?\.closeChat\?\.\(chat\);\s*meshWatcher\(\)\?\.closeChat\?\.\(chat\);/);
    expect(src).toMatch(/flags\.closed === true\) await this\.flagChat\(chat, 'closed', false\)/);
    const ih = fs.readFileSync(path.join(__dirname, '../../src/main/ipc-handlers.ts'), 'utf8');
    expect(ih).toMatch(/if \(started\) \{ const ui = activeMeshUi\(\); if \(ui\) void ui\.chatOpened\(/);
  });
});
