// What a visit (a browser or phone on Remote access) may do about a chat that did not start on this computer: read THAT chat's record, "Try again" and "Send back".
// Only while the chat is one of its own tabs (a watched copy shown to every connected screen: a computer with no window of its own). Nothing else of the Mesh opens.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel, serveRemoteChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats, PHONE_VIEW } from '../../src/main/mesh-remote-chats';
import { IPC } from '../../src/shared/backend-contract';

const FAILED = { version: 'ab12', detail: 'exit code 7', from: { id: 'lap', name: 'Laptop' } };
const fact = (chatId: string, over: object = {}) => ({ chatId, sessionId: chatId.split(':')[1], title: 'Private title', cwd: '/home/x', note: 'mine', ...over });
function world(o: { open?: string[] } = {}) {
  const all = [fact('claude-code:stuck', { startFailed: FAILED }), fact('claude-code:fine'), fact('claude-code:unopened', { startFailed: FAILED })];
  const ui = {
    chatFacts: vi.fn(async (only?: string) => all.filter((f) => !only || f.chatId === only)),
    continueHere: vi.fn(async () => ({ ok: true, sessionId: 'stuck' })),
    moveChat: vi.fn(async () => ({ ok: true, chatId: 'claude-code:stuck' })),
    state: vi.fn(), openChat: vi.fn(),
  };
  setActiveMeshUi(ui as never);
  bindRemoteChats({ infosFor: (w?: number) => (w === PHONE_VIEW ? (o.open ?? ['claude-code:stuck', 'claude-code:fine']).map((chatId) => ({ id: chatId.split(':')[1], chatId })) : []) } as never);
  return ui;
}
afterEach(() => { setActiveMeshUi(null); bindRemoteChats(null); });

const visit = async (name: string, payload: unknown, opts: { owner?: boolean; peer?: boolean } = {}) =>
  (await serveRemoteChannel(findChannel(name)!, payload, { door: 'remote', runtime: null, broadcast: vi.fn(), ...(opts.peer ? { peer: true } : {}) } as never, { owner: opts.owner })) as { reply: true; payload: any };
const refusal = (name: string) => ({ ok: false, unsupported: true, error: `This feature isn't available over remote access yet (${name}).` });

describe('a visit and a chat that did not start here', () => {
  it('reads that one chat\'s record, and nothing else about it', async () => {
    world();
    expect((await visit(IPC.MESH_CHATS, { chatId: 'claude-code:stuck' })).payload).toEqual([{ chatId: 'claude-code:stuck', startFailed: FAILED }]);
  });
  it.each([
    ['the whole list', undefined], ['a chat that started fine', { chatId: 'claude-code:fine' }],
    ['a stuck chat it does not have open', { chatId: 'claude-code:unopened' }], ['a chat that does not exist', { chatId: 'claude-code:none' }],
  ])('is refused %s, and both buttons for it', async (_what, req) => {
    const ui = world();
    expect((await visit(IPC.MESH_CHATS, req)).payload).toEqual(refusal(IPC.MESH_CHATS));
    expect((await visit(IPC.MESH_CONTINUE_HERE, req)).payload).toEqual(refusal(IPC.MESH_CONTINUE_HERE));
    expect((await visit(IPC.MESH_MOVE_CHAT, { ...req, to: 'lap' })).payload).toEqual(refusal(IPC.MESH_MOVE_CHAT));
    expect(ui.continueHere).not.toHaveBeenCalled(); expect(ui.moveChat).not.toHaveBeenCalled();
  });
  it('"Try again" passes on only the chat; asking afterwards whether it came up is let through once its tab has gone', async () => {
    const ui = world();
    await visit(IPC.MESH_CONTINUE_HERE, { chatId: 'claude-code:stuck', talkOnly: true, restricted: true, model: 'haiku' });
    expect(ui.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:stuck' });
    bindRemoteChats({ infosFor: () => [] } as never);
    await visit(IPC.MESH_CONTINUE_HERE, { chatId: 'claude-code:stuck', startedSession: 'stuck' });
    expect(ui.continueHere).toHaveBeenLastCalledWith({ chatId: 'claude-code:stuck', startedSession: 'stuck' });
  });
  it('"Send back" goes only to the computer the chat came from', async () => {
    const ui = world();
    expect((await visit(IPC.MESH_MOVE_CHAT, { chatId: 'claude-code:stuck', to: 'other' })).payload).toEqual(refusal(IPC.MESH_MOVE_CHAT));
    expect(ui.moveChat).not.toHaveBeenCalled();
    await visit(IPC.MESH_MOVE_CHAT, { chatId: 'claude-code:stuck', to: 'lap', model: 'haiku', talk: true });
    expect(ui.moveChat).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'claude-code:stuck', to: 'lap', model: undefined }));
    expect(ui.moveChat.mock.calls[0]).not.toHaveProperty([0, 'talk']);
  });
  it('the other Mesh calls stay refused, a paired device\'s door is unchanged, and the app\'s own page keeps everything', async () => {
    const ui = world();
    for (const name of [IPC.MESH_STATE, IPC.MESH_OPEN_CHAT, IPC.MESH_NOTICES, IPC.MESH_MOVE_FACTS]) expect((await visit(name, { chatId: 'claude-code:stuck' })).payload, name).toMatchObject({ unsupported: true });
    expect(ui.state).not.toHaveBeenCalled(); expect(ui.openChat).not.toHaveBeenCalled();
    for (const name of [IPC.MESH_CHATS, IPC.MESH_CONTINUE_HERE, IPC.MESH_MOVE_CHAT]) expect((await visit(name, { chatId: 'claude-code:stuck' }, { peer: true })).payload, name).toMatchObject({ peerRefused: true });
    expect((await visit(IPC.MESH_CHATS, undefined, { owner: true })).payload).toHaveLength(3);
  });
});
