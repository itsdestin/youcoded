// The Devices layer's two "run it there" calls (watching deck 2, T-3..T-5): the facts the popup lists, and the move itself. A stand-in service answers what they ask.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { meshChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';

const SELF = 'aa'.repeat(16); const DESK = 'bb'.repeat(16); const PHONE = 'cc'.repeat(16);
const id = (h: string) => Buffer.from(h, 'hex');
type Out = { ok: true; notes: string[] } | { ok: false; reason: string; notes: string[] };
function ui(o: { online?: string[]; out?: Out; shared?: boolean; project?: string | null; host?: string; preflight?: string | null; answered?: boolean } = {}) {
  const moveChatTo = vi.fn(async (_to: string, _chat: string, _check?: boolean, _model?: string): Promise<Out> => o.out ?? { ok: true, notes: [] });
  const svc = {
    inSet: () => true, removedHere: () => false, status: () => ({ deviceId: SELF, directPeers: [] }), o: { platform: 'linux' },
    roster: { activeDevices: () => [[SELF, 'Laptop'], [DESK, 'Desktop'], [PHONE, 'Phone']].map(([d, n]) => ({ deviceId: id(d), name: n, platform: 'linux' })), confirmedIds: () => new Set([SELF, DESK, PHONE]), entries: () => [] },
    keepers: () => [], superHostId: () => null /* WHY: rows() asks who holds the super-host role (super-host work); nobody does here */, seen: { firstSeen: () => 0, get: () => null },
    devicesOnline: async () => o.online ?? [DESK], chatOfVersion: (v: string) => (v === 'ab12' ? 'claude-code:abc' : null),
    chats: async () => [{ chatId: 'claude-code:abc', project: o.project === undefined ? '/home/x/p' : o.project, hostDevice: o.host ?? DESK }],
    projectIsHereFor: async () => true,
    talkOnlyPreflight: async () => o.preflight ?? null,
    projectAnswered: async () => (o as { answered?: boolean }).answered === true, noteProjectAnswered: async () => undefined, projectNeedsSync: async (r: { project?: string | null }) => !!r.project && o.shared !== true, moveChatTo, holdForContinue: async () => ({ refused: null, notes: [], held: null }),
  };
  return { ui: new MeshDevicesUi(svc as never), moveChatTo };
}
afterEach(() => setActiveMeshUi(null));

describe('moveFacts', () => {
  it('names the device and says the project is not shared when it is not', async () => {
    const r = await ui().ui.moveFacts({ version: 'ab12', to: DESK });
    expect(r).toEqual({ ok: true, facts: { chatId: 'claude-code:abc', targetName: 'Desktop', chatIsHere: false, projectNotShared: true, targetRefuses: null, replyRunning: false, runtime: 'claude-code' } });
  });
  it('says nothing about sharing when the project is shared or the chat has none', async () => {
    expect(await ui({ shared: true }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { projectNotShared: false } });
    expect(await ui({ project: null }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { projectNotShared: false } });
  });
  it('reports what the other device proved (no model there) and what it refuses by name', async () => {
    expect(await ui({ out: { ok: false, reason: 'model-missing', notes: [] } }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { targetRefuses: 'model-missing' } });
    expect(await ui({ out: { ok: false, reason: 'reply-running', notes: [] } }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { replyRunning: true, targetRefuses: null } });
    expect(await ui({ out: { ok: false, reason: 'project-missing', notes: [] } }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { targetRefuses: 'project-missing' } });
  });
  it('passes on the other device\'s models, and reads them strictly', async () => {
    const offer = { providers: [{ id: 'p2', label: 'Theirs', type: 'openai', ready: true }], catalog: [{ id: 'm2', providerId: 'p2', label: 'Their Model' }, { id: 3 }] };
    const out = (detail: string) => ({ ok: false as const, reason: 'model-missing', notes: [], detail });
    expect(await ui({ out: out(JSON.stringify(offer)) }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { targetModels: { catalog: [{ id: 'm2', providerId: 'p2', label: 'Their Model' }] } } });
    expect(((await ui({ out: out('not a list') }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })) as { facts: object }).facts).not.toHaveProperty('targetModels');
  });
  it('says which kind of chat it is (the model picker is offered for Claude Code chats only)', async () => {
    expect(await ui().ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { runtime: 'claude-code' } });
  });
  it('claims nothing when the other device does not answer', async () => {
    expect(await ui({ out: { ok: false, reason: 'no-answer', notes: [] } }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { targetRefuses: null, replyRunning: false } });
  });
  it('bringing a chat HERE to a device with no working sign-in is refused by name, so the screen can offer signing in', async () => {
    expect(await ui({ online: [DESK], preflight: 'signed-out' }).ui.moveFacts({ chatId: 'claude-code:abc', to: SELF })).toMatchObject({ facts: { targetRefuses: 'signed-out' } });
    expect(await ui({ online: [DESK], preflight: null }).ui.moveFacts({ chatId: 'claude-code:abc', to: SELF })).toMatchObject({ facts: { targetRefuses: null } });
    // a move to ANOTHER device is that device's own answer, never this device's sign-in
    expect(await ui({ preflight: 'signed-out' }).ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { targetRefuses: null } });
  });
  it('only asks the other device to CHECK (never to move)', async () => {
    const t = ui(); await t.ui.moveFacts({ chatId: 'claude-code:abc', to: DESK });
    expect(t.moveChatTo).toHaveBeenCalledWith(DESK, 'claude-code:abc', true);
  });
});

describe('moveChat', () => {
  it('asks the device to take the chat over and says ok', async () => {
    const t = ui();
    expect(await t.ui.moveChat({ version: 'ab12', to: DESK })).toEqual({ ok: true, chatId: 'claude-code:abc' });
    expect(t.moveChatTo).toHaveBeenCalledWith(DESK, 'claude-code:abc', false, undefined, {});
  });
  it('carries the model the person picked (a plain alias only) to the engine', async () => {
    const t = ui();
    await t.ui.moveChat({ chatId: 'claude-code:abc', to: DESK, model: 'opus[1m]' });
    expect(t.moveChatTo).toHaveBeenLastCalledWith(DESK, 'claude-code:abc', false, 'opus[1m]', {});
    await t.ui.moveChat({ chatId: 'claude-code:abc', to: DESK, model: 'x; rm -rf /' });
    expect(t.moveChatTo).toHaveBeenLastCalledWith(DESK, 'claude-code:abc', false, undefined, {});
    await t.ui.moveChat({ chatId: 'claude-code:abc', to: DESK, binding: { providerId: 'p2', modelId: 'qwen/m2' } });
    expect(t.moveChatTo).toHaveBeenLastCalledWith(DESK, 'claude-code:abc', false, 'qwen/m2', { provider: 'p2' });
  });
  it('refuses, asking nobody, for: this device, a device that is off, an unknown device, an unknown chat', async () => {
    const t = ui();
    expect(await t.ui.moveChat({ chatId: 'claude-code:abc', to: SELF })).toEqual({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect(await t.ui.moveChat({ chatId: 'claude-code:abc', to: PHONE })).toEqual({ ok: false, failure: { reason: 'device-offline' } });
    expect(await t.ui.moveChat({ chatId: 'claude-code:abc', to: 'dd'.repeat(16) })).toEqual({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect(await t.ui.moveChat({ version: 'ff00', to: DESK })).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(t.moveChatTo).not.toHaveBeenCalled();
  });
  it.each([['project-missing', 'project-missing'], ['reply-running', 'reply-running'], ['model-missing', 'model-missing'], ['signed-out', 'signed-out'], ['cannot-start', 'cannot-start'], ['busy', 'target-busy'], ['no-answer', 'no-answer'], ['chat-unreachable', 'chat-unreachable'], ['error', 'error']])('the other device\'s "%s" is the named reason "%s"', async (said, reason) => {
    expect(await ui({ out: { ok: false, reason: said, notes: [] } }).ui.moveChat({ chatId: 'claude-code:abc', to: DESK })).toEqual({ ok: false, failure: { reason } });
  });
});

describe('a person who once chose to go on without the project', () => {
  it('is not asked again: no sharing question, and the move carries the choice', async () => {
    const x = ui({ answered: true });
    expect(await x.ui.moveFacts({ chatId: 'claude-code:abc', to: DESK })).toMatchObject({ facts: { projectNotShared: false } });
    expect(x.moveChatTo).toHaveBeenLastCalledWith(DESK, 'claude-code:abc', true, undefined, { talk: true });
    await x.ui.moveChat({ chatId: 'claude-code:abc', to: DESK });
    expect(x.moveChatTo).toHaveBeenLastCalledWith(DESK, 'claude-code:abc', false, undefined, { talk: true });
  });
});

describe('the move channels', () => {
  const facts = meshChannels.find((c) => c.name === 'mesh:move-facts')!; const move = meshChannels.find((c) => c.name === 'mesh:move-chat')!;
  it('exist and refuse a visiting browser', () => { expect(facts.remoteAllowed).toBe(false); expect(move.remoteAllowed).toBe(false); });
  it('with the Mesh off answer a named "off" and do nothing', async () => {
    expect(await move.handler({ chatId: 'x', to: DESK } as never, {} as never)).toEqual({ ok: false, failure: { reason: 'off' } });
    expect(await facts.handler({} as never, {} as never)).toEqual({ ok: false, failure: { reason: 'off' } });
  });
  it('pass only strings to the engine layer', async () => {
    const moveChat = vi.fn(async () => ({ ok: true }));
    setActiveMeshUi({ moveChat } as never);
    await move.handler({ chatId: 5, version: 'ab12', to: DESK } as never, {} as never);
    expect(moveChat).toHaveBeenCalledWith({ chatId: undefined, version: 'ab12', to: DESK });
  });
});
