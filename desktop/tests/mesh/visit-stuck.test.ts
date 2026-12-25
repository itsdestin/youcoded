// What a visit (a browser or phone on Remote access) may do about a chat that did not start on this computer: read THAT chat's record, "Try again" and "Send back".
// It has its own four calls, which take the chat and nothing else. Every general Mesh call stays closed to it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel, serveRemoteChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats, PHONE_VIEW, RemoteChats } from '../../src/main/mesh-remote-chats';
import { AudienceFills } from '../../src/main/audience-fill';
import { IPC } from '../../src/shared/backend-contract';

const FAILED = { version: 'ab12', detail: 'exit code 7', from: { id: 'lap', name: 'Laptop' } };
const fact = (chatId: string, over: object = {}) => ({ chatId, sessionId: chatId.split(':')[1], title: 'Private title', cwd: '/home/x', note: 'mine', ...over });
const ME = -5;
function world() {
  const all: any[] = [fact('claude-code:stuck', { startFailed: FAILED }), fact('claude-code:fine'), fact('claude-code:unopened', { startFailed: FAILED })];
  const ui = {
    chatFacts: vi.fn(async (only?: string) => all.filter((f) => !only || f.chatId === only)),
    continueHere: vi.fn(async () => ({ ok: true, sessionId: 'stuck' })),
    moveChat: vi.fn(async () => ({ ok: true, chatId: 'claude-code:stuck' })),
  };
  setActiveMeshUi(ui as never);
  // visitor ME has the stuck and the fine chat open; visitor -6 has nothing open
  bindRemoteChats({ visitHasOpen: (chat: string, who: number) => who === ME && ['claude-code:stuck', 'claude-code:fine'].includes(chat) } as never);
  return { ui, all };
}
afterEach(() => { setActiveMeshUi(null); bindRemoteChats(null); });

const visit = async (name: string, payload: unknown, o: { who?: number; owner?: boolean; peer?: boolean } = {}) =>
  (await serveRemoteChannel(findChannel(name)!, payload, { door: 'remote', runtime: null, broadcast: vi.fn(), audienceId: o.who ?? ME, ...(o.peer ? { peer: true } : {}) } as never, { owner: o.owner })) as { reply: true; payload: any };
const NOTHING = { ok: false, failure: { reason: 'cancelled' } };

describe('a visit and a chat that did not start here', () => {
  it('reads that one chat\'s record, and nothing else about it', async () => {
    world();
    expect((await visit(IPC.MESH_VISIT_RECORD, { chatId: 'claude-code:stuck' })).payload).toEqual({ chatId: 'claude-code:stuck', startFailed: FAILED });
  });
  it.each([
    ['no chat named', {}], ['another chat, which started fine', { chatId: 'claude-code:fine' }], ['a chat that does not exist', { chatId: 'claude-code:none' }],
    ['a stuck chat the visitor does not have open', { chatId: 'claude-code:unopened' }],
  ])('gets nothing and does nothing for %s', async (_what, req) => {
    const { ui } = world();
    expect((await visit(IPC.MESH_VISIT_RECORD, req)).payload).toBeNull();
    expect((await visit(IPC.MESH_VISIT_TRY_AGAIN, req)).payload).toEqual(NOTHING);
    expect((await visit(IPC.MESH_VISIT_SEND_BACK, req)).payload).toEqual(NOTHING);
    expect(ui.continueHere).not.toHaveBeenCalled(); expect(ui.moveChat).not.toHaveBeenCalled();
  });
  it('gets nothing for a chat another visitor has open', async () => {
    const { ui } = world();
    for (const name of [IPC.MESH_VISIT_TRY_AGAIN, IPC.MESH_VISIT_SEND_BACK]) expect((await visit(name, { chatId: 'claude-code:stuck' }, { who: -6 })).payload).toEqual(NOTHING);
    expect((await visit(IPC.MESH_VISIT_RECORD, { chatId: 'claude-code:stuck' }, { who: -6 })).payload).toBeNull();
    expect(ui.continueHere).not.toHaveBeenCalled(); expect(ui.moveChat).not.toHaveBeenCalled();
  });
  it('stops as soon as the record is gone', async () => {
    const { ui, all } = world();
    delete all[0].startFailed;
    expect((await visit(IPC.MESH_VISIT_RECORD, { chatId: 'claude-code:stuck' })).payload).toBeNull();
    for (const name of [IPC.MESH_VISIT_TRY_AGAIN, IPC.MESH_VISIT_SEND_BACK]) expect((await visit(name, { chatId: 'claude-code:stuck' })).payload).toEqual(NOTHING);
    expect(ui.continueHere).not.toHaveBeenCalled(); expect(ui.moveChat).not.toHaveBeenCalled();
  });
  it('both buttons take the chat and nothing else: the computer to send it back to comes from the record', async () => {
    const { ui, all } = world();
    const extra = { chatId: 'claude-code:stuck', to: 'other', talkOnly: true, restricted: true, model: 'haiku', startedSession: 'x', version: 'cd34' };
    await visit(IPC.MESH_VISIT_TRY_AGAIN, extra);
    expect(ui.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:stuck' });
    await visit(IPC.MESH_VISIT_SEND_BACK, extra);
    expect(ui.moveChat).toHaveBeenLastCalledWith({ chatId: 'claude-code:stuck', to: 'lap' });
    delete all[0].startFailed.from;
    all[0].startFailed = { version: 'ab12', detail: 'x' };
    expect((await visit(IPC.MESH_VISIT_SEND_BACK, extra)).payload).toEqual(NOTHING);
    expect(ui.moveChat).toHaveBeenCalledTimes(1);
  });
  it('confirms a restart once, only for the visitor whose own press got it', async () => {
    const { ui } = world();
    ui.continueHere.mockResolvedValueOnce({ ok: true, sessionId: 'conv', resume: {} } as never);
    const chat = { chatId: 'claude-code:stuck', startedSession: 'other' };
    expect((await visit(IPC.MESH_VISIT_STARTED, chat)).payload).toEqual(NOTHING); // nothing pressed yet
    await visit(IPC.MESH_VISIT_TRY_AGAIN, chat);
    expect((await visit(IPC.MESH_VISIT_STARTED, chat, { who: -6 })).payload).toEqual(NOTHING);
    expect((await visit(IPC.MESH_VISIT_STARTED, { chatId: 'claude-code:fine' })).payload).toEqual(NOTHING);
    await visit(IPC.MESH_VISIT_STARTED, chat);
    expect(ui.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:stuck', startedSession: 'conv' });
    expect((await visit(IPC.MESH_VISIT_STARTED, chat)).payload).toEqual(NOTHING);
    expect(ui.continueHere).toHaveBeenCalledTimes(2);
  });
  it('these four are the only Mesh calls a visit can reach', () => {
    const open = Object.values(IPC).filter((n) => n.startsWith('mesh:') && findChannel(n) && findChannel(n)!.remoteAllowed !== false && !findChannel(n)!.desktopOnly);
    expect(open.sort()).toEqual([IPC.MESH_VISIT_RECORD, IPC.MESH_VISIT_STARTED, IPC.MESH_VISIT_SEND_BACK, IPC.MESH_VISIT_TRY_AGAIN].sort());
  });
  it('every general Mesh call stays closed to it, a paired device may not use these, and they answer no window', async () => {
    const { ui } = world();
    for (const name of [IPC.MESH_STATE, IPC.MESH_CHATS, IPC.MESH_OPEN_CHAT, IPC.MESH_NOTICES, IPC.MESH_MOVE_FACTS, IPC.MESH_CONTINUE_HERE, IPC.MESH_MOVE_CHAT]) {
      expect(findChannel(name)!.remoteAllowed, name).toBe(false);
      expect((await visit(name, { chatId: 'claude-code:stuck', to: 'lap' })).payload, name).toMatchObject({ unsupported: true });
    }
    for (const name of [IPC.MESH_VISIT_RECORD, IPC.MESH_VISIT_STARTED, IPC.MESH_VISIT_TRY_AGAIN, IPC.MESH_VISIT_SEND_BACK]) {
      expect((await visit(name, { chatId: 'claude-code:stuck' }, { peer: true })).payload, name).toMatchObject({ peerRefused: true });
      expect(await findChannel(name)!.handler({ chatId: 'claude-code:stuck' } as never, { door: 'desktop' } as never)).toEqual(name === IPC.MESH_VISIT_RECORD ? null : NOTHING);
    }
    expect(ui.continueHere).not.toHaveBeenCalled(); expect(ui.moveChat).not.toHaveBeenCalled();
  });
});

// "Open" is per visitor and ends with the tab: the real bookkeeping.
describe('which chats a visitor has open', () => {
  it('is its own, and is forgotten when it leaves the chat or the tab closes', async () => {
    const told: unknown[][] = [];
    const reply = { ok: true, hostSessionId: 'host-session', before: [], after: [] };
    const proxy = { state: 'live', version: 'v1', hostDevice: 'aa', close: () => undefined, ask: () => undefined, subscribe: (l: any) => { queueMicrotask(() => l.onOpen?.(reply)); return () => undefined; } };
    const chats = new RemoteChats({ fills: new AudienceFills(), phoneView: PHONE_VIEW, toWindow: (...a: unknown[]) => { told.push(a); }, isLocalSession: () => false, defaultWindowId: () => 1, chatOfVersion: () => 'claude-code:stuck' });
    expect((await chats.show(proxy as never, {})).ok).toBe(true);
    const has = (who: number) => chats.visitHasOpen('claude-code:stuck', who);
    expect(has(ME)).toBe(false); // listed to every screen is not opened by this one
    told.length = 0;
    chats.visitOpened('host-session', ME);
    expect([has(ME), has(-6)]).toEqual([true, false]);
    expect(told).toEqual([[PHONE_VIEW, IPC.MESH_NOTICES_CHANGED, [null]]]);
    chats.visitClosed('host-session', ME);
    expect(has(ME)).toBe(false);
    chats.visitOpened('host-session', ME);
    chats.close('host-session');
    expect(has(ME)).toBe(false);
  });
});
