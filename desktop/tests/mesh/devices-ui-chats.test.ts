// The Resume list's three calls on the Devices layer (main/mesh/devices-ui.ts): the chats' facts, opening a chat on a device that is on, and "Continue here".
// A stand-in service answers only what these calls ask; the engine's own takeover and placement are tested where they live (host-change-service, become-host).
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { meshChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import type { ChatRow } from '../../src/main/mesh/chat-read';
import { ccProjectSlug } from '../../src/main/slug-encoding';

// WHY a real folder: Continue here now refuses a chat whose project folder is not on this device (the old tests used a path that exists nowhere)
const PROJECT = os.tmpdir();
const SELF = 'aa'.repeat(16); const PHONE = 'bb'.repeat(16);
const id = (hex: string) => Buffer.from(hex, 'hex');
const row = (over: Partial<ChatRow> = {}): ChatRow => ({
  chatId: 'claude-code:c1', runtime: 'claude-code', title: 'Plan', project: PROJECT, model: null, lastUsedMs: 1, hostDevice: PHONE, hostDeviceName: 'Phone', behindBy: 0, waiting: 0,
  versions: [{ version: 'v-phone', writer: PHONE, writerName: 'Phone', mine: false, lines: 10, conversationLines: 10, replyEnds: 1, state: 'in-sync', behindBy: 0, waiting: 0, stored: 'here', bytes: 100, heldBy: [PHONE] }],
  state: 'ok', lines: 10, deleted: false, logicalVersions: [], notices: [], ...over,
} as ChatRow); // (Partial allows `flags: undefined`, which the exact-optional row type refuses)
function fake(o: { placedAs?: string; devices?: string[]; online?: string[]; chats?: ChatRow[]; takeOver?: () => Promise<string>; hostStatus?: unknown; inSet?: boolean; removed?: boolean } = {}) {
  const devices = o.devices ?? [SELF, PHONE];
  const watchChat = vi.fn(() => ({ proxy: true }));
  const startChatHere = vi.fn(async () => true);
  const preflight = vi.fn(async (): Promise<string | null> => null); const moveChatTo = vi.fn(async () => ({ ok: true }));
  const svc = {
    inSet: () => o.inSet ?? true, removedHere: () => o.removed ?? false,
    roster: { activeDevices: () => devices.map((d) => ({ deviceId: id(d), name: d === SELF ? 'Laptop' : 'Phone' })) },
    devicesOnline: async () => o.online ?? [PHONE], status: () => ({ deviceId: SELF }),
    chats: async () => o.chats ?? [row()], chatList: async () => o.chats ?? [row()], leftoverSessionsOf: () => [], hideableLeftoversOf: async () => [], watchChat,
    // the real service answers these from the project registry; with nothing copied it is the plain folder check
    projectIsHereFor: async (x: string) => (await import('fs')).promises.stat(x).then((st) => st.isDirectory(), () => false), localProjectFolder: async (x: string) => x, hasChatFile: () => true, placedSessionOf: () => o.placedAs ?? null,
    startChatHere: startChatHere, talkOnlyPreflight: preflight, moveChatTo, holdForContinue: async () => ({ refused: null, notes: [], held: null }), releaseContinue: () => {}, takeOver: o.takeOver ?? (async () => 'entry'), placeForPress: async () => undefined, hostStatus: () => o.hostStatus ?? { outcome: 'placed' },
  };
  return { ui: new MeshDevicesUi(svc as never), watchChat, startChatHere, preflight, moveChatTo };
}
afterEach(() => { bindMeshWatcher(null); setActiveMeshUi(null); });

describe('chat facts', () => {
  it('are null (the list stays exactly as it is) with no second device, when removed, or outside a set', async () => {
    expect(await fake({ devices: [SELF] }).ui.chatFacts()).toBeNull();
    expect(await fake({ removed: true }).ui.chatFacts()).toBeNull();
    expect(await fake({ inSet: false }).ui.chatFacts()).toBeNull();
  });
  it('name this device\'s own file for a chat that was placed beside an older one, and say nothing when the file has the chat\'s own id', async () => {
    expect(await fake({ placedAs: 'fresh-id' }).ui.chatFacts()).toMatchObject([{ chatId: 'claude-code:c1', placedAs: 'fresh-id' }]);
    expect((await fake({ placedAs: 'c1' }).ui.chatFacts())![0].placedAs).toBeUndefined();
    expect((await fake().ui.chatFacts())![0].placedAs).toBeUndefined();
  });
  it('say which device runs each chat and whether it is on', async () => {
    expect(await fake().ui.chatFacts()).toMatchObject([{ chatId: 'claude-code:c1', deviceName: 'Phone', deviceOnline: true }]);
    expect(await fake({ online: [] }).ui.chatFacts()).toMatchObject([{ deviceOnline: false }]);
  });
});

describe('opening a chat that runs on a device that is on', () => {
  it('shows the host’s own copy in the asking window', async () => {
    const show = vi.fn(async () => ({ ok: true as const, sessionId: 'host-session' }));
    bindMeshWatcher({ show, close: () => undefined });
    const { ui, watchChat } = fake();
    expect(await ui.openChat('claude-code:c1', 7)).toEqual({ ok: true, sessionId: 'host-session' });
    expect(watchChat).toHaveBeenCalledWith(PHONE, 'v-phone');
    expect(show).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ windowId: 7, name: 'Plan' }));
  });
  it('no copy by the named host is held: the chat is not opened from another device\'s copy', async () => {
    bindMeshWatcher({ show: vi.fn(async () => ({ ok: true as const, sessionId: 'host-session' })), close: () => undefined });
    const base = row();
    const other = { ...base.versions[0], version: 'v-other', writer: 'cc'.repeat(16), writerName: 'Tablet' };
    const { ui, watchChat } = fake({ chats: [{ ...base, versions: [other] } as ChatRow] });
    expect(await ui.openChat('claude-code:c1', 7)).toEqual({ ok: false, reason: 'copy-not-here-yet' });
    expect(watchChat).not.toHaveBeenCalled();
  });
  it('a host that holds two copies of the chat: the copy the control log names as running is the one opened', async () => {
    bindMeshWatcher({ show: vi.fn(async () => ({ ok: true as const, sessionId: 'host-session' })), close: () => undefined });
    const base = row(); const old = { ...base.versions[0], version: 'v-phone-old', lines: 3 };
    const { ui, watchChat } = fake({ chats: [{ ...base, versions: [old, base.versions[0]], mainVersion: 'v-phone' } as ChatRow] });
    await ui.openChat('claude-code:c1', 7);
    expect(watchChat).toHaveBeenCalledWith(PHONE, 'v-phone');
    const again = fake({ chats: [{ ...base, versions: [old, base.versions[0]], mainVersion: 'v-phone-old' } as ChatRow] });
    await again.ui.openChat('claude-code:c1', 7);
    expect(again.watchChat).toHaveBeenCalledWith(PHONE, 'v-phone-old');
  });
  it('is refused by name when the device is off, when the chat runs here, or when it is unknown', async () => {
    bindMeshWatcher({ show: async () => ({ ok: true, sessionId: 'x' }), close: () => undefined });
    expect(await fake({ online: [] }).ui.openChat('claude-code:c1')).toEqual({ ok: false, reason: 'device-offline' });
    expect(await fake({ chats: [row({ hostDevice: SELF })] }).ui.openChat('claude-code:c1')).toEqual({ ok: false, reason: 'runs-here' });
    expect(await fake().ui.openChat('claude-code:nope')).toEqual({ ok: false, reason: 'no-such-chat' });
  });
  it('says so when the window layer is not there', async () => {
    expect(await fake().ui.openChat('claude-code:c1')).toEqual({ ok: false, reason: 'not-available' });
  });
});

describe('Continue here', () => {
  it('takes the chat over and answers the id to resume it under', async () => {
    expect(await fake().ui.continueHere({ chatId: 'claude-code:c1' })).toEqual({ ok: true, sessionId: 'c1', resume: { projectSlug: ccProjectSlug(PROJECT), projectPath: PROJECT, provider: 'claude', model: null } });
  });
  it('answers the fresh id when the transcript was placed beside an older file', async () => {
    const r = await fake({ hostStatus: { outcome: 'placed', beside: { sessionId: 'fresh-id' } } }).ui.continueHere({ chatId: 'claude-code:c1' });
    expect(r).toMatchObject({ ok: true, sessionId: 'fresh-id' });
  });
  it('a second press on a chat already this device’s still answers ok', async () => {
    expect(await fake({ takeOver: async () => { throw new Error('already-host'); } }).ui.continueHere({ chatId: 'claude-code:c1' })).toMatchObject({ ok: true });
  });
  it.each([
    ['no-such-chat', 'chat-not-found'], ['checking', 'chat-checking'], ['chat-body-on-no-device-that-is-on: Phone', 'chat-unreachable'],
    ['chat-too-big-to-fetch-back (limit 1 bytes)', 'chat-too-big'], ['something else', 'error'],
  ])('names the engine’s refusal "%s" as %s', async (message, reason) => {
    expect(await fake({ takeOver: async () => { throw new Error(message); } }).ui.continueHere({ chatId: 'claude-code:c1' })).toEqual({ ok: false, failure: { reason } });
  });
  it('says "chat-arriving" while the chat is still being put in place', async () => {
    expect(await fake({ hostStatus: { outcome: 'waiting', why: 'lines still arriving' } }).ui.continueHere({ chatId: 'claude-code:c1' })).toEqual({ ok: false, failure: { reason: 'chat-arriving' } });
  });
});

describe('the channels', () => {
  const ch = (name: string) => meshChannels.find((c) => c.name === name)!;
  it('answer "off" with nothing running and are closed to a visiting browser', async () => {
    for (const n of ['mesh:chats', 'mesh:open-chat', 'mesh:continue-here']) expect(ch(n).remoteAllowed).toBe(false);
    expect(await (ch('mesh:chats').handler as never as (p: unknown, c: unknown) => Promise<unknown>)({}, {})).toEqual([]);
    expect(await (ch('mesh:open-chat').handler as never as (p: unknown, c: unknown) => Promise<unknown>)({ chatId: 'x' }, {})).toEqual({ ok: false, reason: 'off' });
    expect(await (ch('mesh:continue-here').handler as never as (p: unknown, c: unknown) => Promise<unknown>)({ chatId: 'x' }, {})).toEqual({ ok: false, failure: { reason: 'off' } });
  });
});

describe('an Antigravity chat does not move between devices yet', () => {
  it('Continue here and Move are refused, and nothing is taken over or started', async () => {
    const t = fake();
    expect(await t.ui.continueHere({ chatId: 'antigravity:a1' })).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(await t.ui.moveChat({ chatId: 'antigravity:a1', to: 'other' })).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(t.startChatHere).not.toHaveBeenCalled(); expect(t.moveChatTo).not.toHaveBeenCalled();
  });
});

describe('Continue here when the chat\'s project folder is not on this device (talk-only engine)', () => {
  const GONE = '/definitely/not/a/folder/on/this/device';
  it('is refused by name, and nothing is taken over (it used to resume in the home folder without a word)', async () => {
    const takeOver = vi.fn(async () => 'entry');
    const t = fake({ chats: [row({ project: GONE })], takeOver });
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1' })).toEqual({ ok: false, failure: { reason: 'project-missing' } });
    expect(takeOver).not.toHaveBeenCalled();
    expect(t.startChatHere).not.toHaveBeenCalled();
  });
  it('with talkOnly it takes the chat over, starts it itself in talk-only mode (naming the device the files are on) and says `started`, with no resume target for the window', async () => {
    const takeOver = vi.fn(async () => 'entry');
    const t = fake({ chats: [row({ project: GONE })], takeOver });
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true })).toEqual({ ok: true, sessionId: 'c1', started: true });
    expect(takeOver).toHaveBeenCalled();
    expect(t.startChatHere).toHaveBeenCalledWith('claude-code:c1', { talkOnly: true, filesOn: 'Phone' });
  });
  it('restricted: with the project HERE it still takes the chat over, starts it without files (restricted, talk-only) and says `started`; nothing is refused as project-missing', async () => {
    const takeOver = vi.fn(async () => 'entry');
    const t = fake({ chats: [row({ project: (await import('os')).tmpdir() })], takeOver });
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true, restricted: true })).toEqual({ ok: true, sessionId: 'c1', started: true });
    expect(takeOver).toHaveBeenCalled();
    expect(t.startChatHere).toHaveBeenCalledWith('claude-code:c1', { talkOnly: true, filesOn: 'Phone', restricted: true });
    // the same call without `restricted` is the ordinary one: the window resumes it itself, no engine start
    t.startChatHere.mockClear();
    const plain = await t.ui.continueHere({ chatId: 'claude-code:c1' });
    expect(plain).toMatchObject({ ok: true }); expect(t.startChatHere).not.toHaveBeenCalled();
  });
  it('every check that can refuse runs BEFORE the takeover: a device without the model answers the real reason and the chat is not taken over', async () => {
    const takeOver = vi.fn(async () => 'entry');
    const t = fake({ chats: [row({ project: GONE })], takeOver });
    t.preflight.mockResolvedValueOnce('model-missing');
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true })).toEqual({ ok: false, failure: { reason: 'model-missing' } });
    expect(takeOver).not.toHaveBeenCalled(); expect(t.startChatHere).not.toHaveBeenCalled(); expect(t.moveChatTo).not.toHaveBeenCalled();
  });
  it('a start that still fails after the takeover hands the chat back to the device it came from, and says the real reason', async () => {
    const t = fake({ chats: [row({ project: GONE })] });
    t.startChatHere.mockResolvedValueOnce(false);
    t.preflight.mockResolvedValueOnce(null).mockResolvedValueOnce('signed-out');
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true })).toEqual({ ok: false, failure: { reason: 'signed-out', here: true, back: 'claude-code:c1' } });
    expect(t.moveChatTo).toHaveBeenCalledWith(PHONE, 'claude-code:c1');
  });
  it('startPlanFor passes the engine\'s plan on with the chat id, and says nothing for a chat the engine has no plan for', async () => {
    fake({ chats: [row()] });
    const plan = { talkOnly: true, note: 'N' };
    const svc = { inSet: () => true, windowStartPlan: vi.fn(async (c: string) => (c === 'claude-code:c1' ? plan : null)) };
    const ui = new MeshDevicesUi(svc as never);
    expect(await ui.startPlanFor('claude-code', 'c1', false)).toEqual({ chatId: 'claude-code:c1', talkOnly: true, note: 'N' });
    expect(await ui.startPlanFor('claude-code', 'nope', false)).toBeNull();
    expect(svc.windowStartPlan).toHaveBeenCalledWith('claude-code:c1', false);
    expect(await new MeshDevicesUi({ inSet: () => false } as never).startPlanFor('claude-code', 'c1', false)).toBeNull();
  });
  it('a hand-back that does not happen is not hidden: the answer says it stayed here, never "that device"', async () => {
    const t = fake({ chats: [row({ project: GONE })] });
    t.startChatHere.mockResolvedValueOnce(false);
    t.preflight.mockResolvedValueOnce(null).mockResolvedValueOnce('signed-out');
    t.moveChatTo.mockResolvedValueOnce({ ok: false, reason: 'no-answer' } as never);
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true })).toEqual({ ok: false, failure: { reason: 'signed-out', here: true, stayed: 'claude-code:c1' } });
  });
  it('with the other device off the chat is not handed back (it stays here, startable again)', async () => {
    const t = fake({ chats: [row({ project: GONE })], online: [] });
    t.startChatHere.mockResolvedValueOnce(false);
    expect(await t.ui.continueHere({ chatId: 'claude-code:c1', talkOnly: true })).toEqual({ ok: false, failure: { reason: 'cannot-start', here: true, stayed: 'claude-code:c1' } });
    expect(t.moveChatTo).not.toHaveBeenCalled();
  });
  it('a chat with no project at all is not a missing project', async () => {
    expect(await fake({ chats: [row({ project: null })] }).ui.continueHere({ chatId: 'claude-code:c1' })).toMatchObject({ ok: true, sessionId: 'c1' });
  });
});
