// Closing a chat (the session dropdown / tab X) on ANY device closes THAT OPEN of it on every device (Destin: "simply entering the session dropdown and closing a conversation should move it out of active
// sessions on every device"). Only the person's own close travels, and the mark names the open it closed. Quitting, sleeping, a crash, a move and "Continue here" never travel.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';
import { makeMoveHost } from '../../src/main/mesh-move-host';
import { createWelcomeBackStore } from '../../src/main/welcome-back-store';
import { cancelPending, startPending } from '../../src/renderer/components/mesh/pending-move';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

afterEach(async () => { bindRemoteChats(null); bindMeshHost(null); setActiveMeshUi(null); (await import('../../src/main/ipc/session')).bindSessionOps(null); vi.useRealTimers(); });

/** The same call a window makes: the person's own close says `userClose`; every other caller sends the bare id. */
async function closeAs(sessionId: string, userClose: boolean): Promise<boolean> {
  const { findChannel } = await import('../../src/main/ipc/channel-table');
  return (findChannel(IPC.SESSION_DESTROY)!.handler as (p: unknown, c: unknown) => Promise<boolean>)({ sessionId, ...(userClose ? { userClose: true } : {}) }, { door: 'desktop' });
}
const fakeUi = () => ({ closed: [] as string[], chatOfVersion: (v: string) => (v === 'chat-1' ? 'claude-code:c1' : null), userClosedChat: async function (this: { closed: string[] }, c: string, open: string) { this.closed.push(`${c}@${open}`); } });
async function watching(instance: string | null) {
  const w = await watchWorld(['host', 'watcher']); const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set('chat-1', 'claim-1');
  const baseOpen = host.chat.open.bind(host.chat);
  let ended = false;
  host.chat.open = async (v: string) => { if (ended) return { ok: false as const, gone: true, refused: 'closed' as const }; const o = await baseOpen(v); return { ok: true as const, reply: { ...(o as any).reply, hostSessionId: 'host-session-1', ...(instance ? { hostInstance: instance } : {}) } }; };
  const sent: Array<{ channel: string }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel) => { sent.push({ channel }); }, isLocalSession: () => false, defaultWindowId: () => 7 });
  bindRemoteChats(rc);
  const showing = rc.show(watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle(); await showing;
  return { rc, sent, /** from now on the running device answers that this chat was closed */ hostEnded: () => { ended = true; } };
}

describe('only the person\'s own close travels (the default is: it does not)', () => {
  it('a close with userClose runs the app\'s teardown, then writes a mark naming the OPEN it closed', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: (id: string) => (id === 's1' ? 'claude-code:c1' : null), instanceOf: () => 'open-A' } as never);
    const order: string[] = [];
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => { order.push('teardown'); return true; } } as never);
    expect(await closeAs('s1', true)).toBe(true);
    expect(order).toEqual(['teardown']);
    expect(ui.closed).toEqual(['claude-code:c1@open-A']);
  });
  it('a close WITHOUT userClose (what a move, "Continue here", an abandoned start send) tears down locally and writes nothing', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:c1', instanceOf: () => 'open-A' } as never);
    const order: string[] = [];
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => { order.push('teardown'); return true; } } as never);
    expect(await closeAs('s1', false)).toBe(true);
    expect(order).toEqual(['teardown']);
    expect(ui.closed).toEqual([]);
  });
  it('a chat whose open is not known travels nowhere (when in doubt the chat is left open elsewhere)', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:c1', instanceOf: () => null } as never);
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => true } as never);
    await closeAs('s1', true);
    expect(ui.closed).toEqual([]);
  });
  it('a MOVE ends the old session without a mark (the move teardown never goes through the close path)', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ sessionIdForChat: () => 's1', chatIdForSession: () => 'claude-code:c1', instanceOf: () => 'open-A' } as never);
    const destroyed: string[] = [];
    const host = makeMoveHost({ busy: () => ({ reply: false, waiting: false }), destroySession: async (id: string, chat?: string) => { destroyed.push(id); destroyed.push(`chat:${chat}`); return true; }, ownerOf: () => 1, createSession: vi.fn(), providerOf: () => null, modelsFor: vi.fn(), claudeSignIn: async () => 'signed-in' } as never);
    await host.endSession('claude-code:c1');
    expect(destroyed).toEqual(['s1', 'chat:claude-code:c1']);   // the window is told which chat the ended tab was (so it can offer to open it where it runs)
    expect(ui.closed).toEqual([]);
  });
  it('closing a tab whose session the engine already ended (a leftover old tab of a moved chat) writes no mark: the chat on the device now running it is not closed (review 5)', async () => {
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    bindMeshHost({ chatIdForSession: () => null, instanceOf: () => null } as never);   // not live here any more: no chat, no open
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => false } as never);
    expect(await closeAs('ended-old-tab', true)).toBe(false);
    expect(ui.closed).toEqual([]);
  });
  it('every caller of session.destroy in the app is known: only the person\'s own close actions pass userClose (a new caller fails here and must choose)', () => {
    const root = path.join(__dirname, '../../src/renderer');
    const hits: string[] = [];
    const walk = (dir: string): void => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) && !f.includes('/dev/')) { fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (/claude\.session\.destroy\(/.test(l) && !/^\s*\/\//.test(l)) hits.push(`${path.relative(root, f)}:${l.includes('userClose: true') ? 'travels' : 'local'}`); }); } } };
    walk(root);
    // MoveChat appears twice: the move's old copy, and the same offer's "Continue on this device" (local, same reason as WatchChat)
    expect(hits.sort()).toEqual([
      'App.tsx:local',                              // a leftover old tab of a moved chat, closed without telling other devices (closeLeftoverTab); an abandoned start (pending tab), "Continue here" closing the watched copy, and the project-copy switch closing the restricted tab (and the new tab when its folder-trust question was declined) (a local close: nothing is told to other devices; the same chat is reopened at once)
      'components/buddy/BuddyChat.tsx:travels',     // the buddy's X is the person's own close
      'components/mesh/MoveChat.tsx:local',         // a move closing the old copy
      'components/mesh/StuckStrip.tsx:local',       // "Send back": only this device's tab, replaced by the watch of the device it went to
      'components/mesh/WatchChat.tsx:local',        // "Continue on this device" (project missing): the engine started the chat HERE, so only this device's watching copy closes. WHY local: it must NOT close the chat on the person's other devices (the host still has it; the person did not close it)
      'hooks/usePhoneSessionActions.ts:travels',    // the session dropdown / tab X / close prompt / a phone
    ].sort().concat([]).flatMap((x) => (x === 'App.tsx:local' ? ['App.tsx:local', 'App.tsx:local', 'App.tsx:local', 'App.tsx:local', 'App.tsx:local'] : x === 'components/mesh/MoveChat.tsx:local' ? [x, x, x] : [x])).sort());
  });
});

describe('closed on a device that only watches the chat', () => {
  it('closes the tab and writes the mark naming the open that tab showed', async () => {
    const { rc } = await watching('open-A');
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => { throw new Error('a watching tab must not run the local teardown'); } } as never);
    expect(await closeAs('host-session-1', true)).toBe(true);
    expect(rc.owns('host-session-1')).toBe(false);
    expect(ui.closed).toEqual(['claude-code:c1@open-A']);
  });
  it('a watched tab whose open is not known writes nothing', async () => {
    await watching(null);
    const ui = fakeUi(); setActiveMeshUi(ui as never);
    (await import('../../src/main/ipc/session')).bindSessionOps({ destroySession: async () => true } as never);
    await closeAs('host-session-1', true);
    expect(ui.closed).toEqual([]);
  });
  it('a mark naming the open this tab shows closes it the normal way; a mark for an OLDER open (or another chat) leaves it alone', async () => {
    const { rc, sent, hostEnded } = await watching('open-B');
    rc.closeChat('claude-code:host-session-1', ['open-A']);     // A closed an earlier open; this tab shows the newer one
    rc.closeChat('claude-code:other', ['open-B']);
    expect(rc.owns('host-session-1')).toBe(true);
    // while the running device answers, it is asked: only it knows whether the chat has been used since that close was made
    rc.closeChat('claude-code:host-session-1', ['open-A', 'open-B']); await settle();
    expect(rc.owns('host-session-1')).toBe(true);
    hostEnded(); rc.closeChat('claude-code:host-session-1', ['open-B']); await settle();
    expect(rc.owns('host-session-1')).toBe(false);
    expect(sent.some((s) => s.channel === IPC.SESSION_DESTROYED)).toBe(true);
  });
});

describe('the device the chat runs on, told that an open was closed elsewhere', () => {
  const app = (live: boolean, openNow: string | null, destroyed: string[], forgot: string[]) => makeMeshHostApp({
    isLive: () => live, providerOf: () => undefined, claudeIdOf: () => 'c1', claudePairs: () => [['desk-1', 'c1']], runtime: () => null, broadcast: () => undefined,
    instanceOf: () => openNow, destroySession: async (id: string) => { destroyed.push(id); return true; }, forgetWelcomeBack: (i: string) => { forgot.push(i); },
  });
  it('ends the session when it is the open named, with the app\'s own teardown, and drops that open from Welcome back', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    await app(true, 'open-A', destroyed, forgot).closeChat!('claude-code:c1', ['open-A']);
    expect(destroyed).toEqual(['desk-1']); expect(forgot).toEqual(['open-A']);
  });
  it('A closes, B reopens before the mark arrives: B\'s newer session survives (and a mark that arrives days late changes nothing either)', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    await app(true, 'open-B', destroyed, forgot).closeChat!('claude-code:c1', ['open-A']);
    expect(destroyed).toEqual([]);
  });
  it('concurrent close and reopen: with both marks around, only the open that was closed ends', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    await app(true, 'open-B', destroyed, forgot).closeChat!('claude-code:c1', ['open-A', 'open-C']);
    expect(destroyed).toEqual([]);
  });
  it('a device that was OFF (no live session) only drops that open from Welcome back', async () => {
    const destroyed: string[] = []; const forgot: string[] = [];
    await app(false, null, destroyed, forgot).closeChat!('claude-code:c1', ['open-A']);
    expect(destroyed).toEqual([]); expect(forgot).toEqual(['open-A']);
  });
});

describe('Welcome back after a close elsewhere', () => {
  const memFs = () => { const files = new Map<string, string>(); return { files, readFile: async (p: string) => { const v = files.get(p); if (v === undefined) throw new Error('ENOENT'); return v; }, writeFile: async (p: string, d: string) => { files.set(p, d); }, rename: async (a: string, b: string) => { files.set(b, files.get(a)!); files.delete(a); } }; };
  it('the closed open is not offered when the device is back, but a newer open of the same chat is', async () => {
    const fsx = memFs(); const st = createWelcomeBackStore('/wb.json', fsx);
    await st.ready;
    st.track('d1', 'conv-1', 'claude', false, 'open-A');
    await st.startup();                                   // the app quit: its strip became the offer
    st.forgetInstance('open-A');                          // the chat was closed on another device while this one was off
    expect(st.offerIds()).toEqual([]);
    await st.flush();
    const st2 = createWelcomeBackStore('/wb.json', fsx); await st2.ready;
    st2.track('d2', 'conv-1', 'claude', false, 'open-B'); await st2.startup();
    st2.forgetInstance('open-A');                         // a late mark for the older open
    expect(st2.offerIds()).toEqual(['conv-1']);
  });
});

describe('a pending move does not outlive the tab', () => {
  it('a move waiting for a reply never runs once the tab is closed (the destroyed event cancels it)', () => {
    vi.useFakeTimers();
    const attempt = vi.fn(async () => 'retry' as const);
    startPending('s1', attempt, 50);
    cancelPending('s1');
    vi.advanceTimersByTime(500);
    expect(attempt).not.toHaveBeenCalled();
    const app = fs.readFileSync(path.join(__dirname, '../../src/renderer/App.tsx'), 'utf8');
    expect(app).toMatch(/forgetNativeStartup\(id\);\s*\n[^\n]*\n\s*cancelPendingMove\(id\);/);
  });
});

describe('the service acts on marks by open (source pin)', () => {
  // WHY the wording changed: a mark is now acted on once per run of the app (it used to be re-run and re-logged on every change); a restart acts on it once more. Marks are still matched by open, never by chat.
  it('reads every `closed:<open>` mark on each change and on start, hands each open to the app once per run, and reopening writes nothing', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/main/mesh/service.ts'), 'utf8');
    expect(src).toMatch(/n\.startsWith\(CLOSED_PREFIX\)/);
    expect(src).toMatch(/meshHost\(\)\?\.closeChat\?\.\(chat, opens\);\s*meshWatcher\(\)\?\.closeChat\?\.\(chat, opens\);/);
    expect(src).toMatch(/#marksHandled\.has\(`\$\{chat\}\|\$\{n\}`\)/);
    expect(src).not.toMatch(/closedSeen|noteChatOpened/);
  });
});
