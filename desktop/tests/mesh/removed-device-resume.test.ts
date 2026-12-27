// A chat whose computer was removed from the group runs nowhere: it is listed, opening it offers to continue, and continuing runs it here with every line. Also with ONE computer left, which the older removal tests never reached.
// Run: nice -n 19 npx vitest run tests/mesh/removed-device-resume.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { cc, native, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMoveHost(null); bindMeshWatcher(null); await W?.stopAll(); });

const ID = '6b1f0c3a-2d4e-4b7a-9c10-8e5f2a7d9b41';
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

async function world(names: string[], runtime: 'claude-code' | 'native' = 'claude-code', /** where the chat works; the default exists on every computer */ cwd: string | ((a: Dev) => string) = os.tmpdir()) {
  W = serviceWorld(names);
  const devs: Dev[] = []; for (const n of names) devs.push(await W.boot(n));
  const [A] = devs;
  await A.svc.createSet(); for (const n of names.slice(1)) await W.pair('A', n);
  await W.until(() => devs.every((d) => d.svc.status().rosterCount >= names.length + 1), 'all know all', 90_000);
  // (each computer has a home folder of its own, as two real ones do)
  for (const d of devs) { d.svc.o.homeFolder = path.join(d.dir, 'home'); }
  bindMoveHost({ hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => null, canStart: async () => null, startSession: async () => true } as never);
  const at = typeof cwd === 'string' ? cwd : cwd(A);
  const dirOf = (d: Dev): string => path.join(runtime === 'native' ? d.nativeDir : d.claudeDir, '-synthetic-project');
  fs.mkdirSync(dirOf(A), { recursive: true });
  const file = path.join(dirOf(A), `${ID}.jsonl`);
  const chat = `${runtime}:${ID}`;
  // (the last prompt has no reply: the computer was taken away while one was being written)
  fs.writeFileSync(file, Buffer.concat(runtime === 'native'
    ? [nl({ v: 1, sessionId: ID, cwd: at, createdAt: 1 }), native.user('a question'), native.text('an answer'), native.complete(), native.user('another')]
    : [cc.user('a question', { cwd: at }), cc.block('h1', 'end_turn'), cc.turnDuration(), cc.user('another', { cwd: at })]));
  await A.svc.chatFeedPoke(); await W.elapse(20_000, 2_000); await W.inSync(60_000);
  for (const d of devs) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [];
  return { devs, chat, file };
}
const lines = async (d: Dev, chat: string): Promise<number> => Math.max(0, ...((await d.svc.chats(chat)).find((r) => r.chatId === chat)?.versions.map((v) => v.lines) ?? []));
const press = async <T>(call: () => Promise<T>): Promise<T> => {
  let done = false; const p = call().finally(() => { done = true; });
  await W.until(() => done, 'the press has an answer', 180_000, 250);
  return p;
};

describe.each(['claude-code', 'native'] as const)('a chat whose computer was removed (%s), one computer left', (runtime) => {
  for (const closed of [true, false]) {
    it(`removed while it was ${closed ? 'closed' : 'on'}: listed, offered, and continued here with its text, also after a restart`, async () => {
      const w = await world(['A', 'B'], runtime);
      const A = w.devs[0]; let B = w.devs[1];
      const held = await lines(B, w.chat);
      expect(held).toBeGreaterThan(2);
      if (closed) await W.stop('A');
      await B.svc.removeDevice(A.svc.status().deviceId);
      await W.elapse(30_000, 2_000);
      await W.stop('B'); B = await W.boot('B'); await W.elapse(30_000, 2_000);
      const ui = new MeshDevicesUi(B.svc);
      expect((await ui.chatFacts())?.find((f) => f.chatId === w.chat)).toMatchObject({ needsContinue: 'removed', isThisDevice: false, contents: 'here' });
      expect(await press(() => ui.openChat(w.chat, 1))).toEqual({ ok: false, reason: 'device-offline' });   // the answer the windows turn into continuing it here
      expect(await ui.startGate(runtime, ID), 'a plain start still goes through continuing it first').toBe(w.chat);
      expect(await press(() => ui.continueHere({ chatId: w.chat }))).toMatchObject({ ok: true });
      expect(await ui.startGate(runtime, ID)).toBeNull();
      expect(await lines(B, w.chat)).toBeGreaterThan(2);
    }, 300_000);
  }
});

describe('a removed computer\'s chat in a folder that only it had', () => {
  it('asks about the folder, as for any such chat, and nothing has moved until the answer', async () => {
    const w = await world(['A', 'B'], 'claude-code', '/only/on/the/removed/computer');
    const [A, B] = w.devs;
    await W.stop('A');
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.elapse(30_000, 2_000);
    const ui = new MeshDevicesUi(B.svc);
    expect(await press(() => ui.continueHere({ chatId: w.chat }))).toEqual({ ok: false, failure: { reason: 'project-missing' } });
    expect((await ui.chatFacts(w.chat))?.[0]).toMatchObject({ needsContinue: 'removed' });
    expect(await press(() => ui.continueHere({ chatId: w.chat, talkOnly: true }))).toMatchObject({ ok: true, started: true });
  }, 300_000);
});

describe('a removed computer\'s chat in its home folder', () => {
  it('continues here, in this computer\'s own home folder', async () => {
    const w = await world(['A', 'B'], 'claude-code', (a) => a.svc.o.homeFolder!);
    const [A, B] = w.devs;
    await W.stop('A');
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.elapse(30_000, 2_000);
    const r = await press(() => new MeshDevicesUi(B.svc).continueHere({ chatId: w.chat }));
    expect(r).toMatchObject({ ok: true, resume: { projectPath: B.svc.o.homeFolder } });
  }, 300_000);
});

describe('a removed computer that comes back', () => {
  it('keeps its own copy and writes nothing into this one', async () => {
    const w = await world(['A', 'B']);
    const [A, B] = w.devs;
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.elapse(30_000, 2_000);
    const ui = new MeshDevicesUi(B.svc);
    expect(await press(() => ui.continueHere({ chatId: w.chat }))).toEqual(expect.objectContaining({ ok: true }));
    const mine = await lines(B, w.chat);
    fs.appendFileSync(w.file, Buffer.concat([cc.block('h2', 'end_turn'), cc.turnDuration(), cc.user('written after it was removed'), cc.block('h3', 'end_turn'), cc.turnDuration()]));
    await A.svc.chatFeedPoke().catch(() => undefined); await W.elapse(60_000, 2_000);
    expect(await lines(B, w.chat)).toBe(mine);
    expect((await ui.chatFacts(w.chat))?.[0]).toMatchObject({ isThisDevice: true });
  }, 300_000);
});

describe('what a removed computer leaves behind', () => {
  it('its cards are taken away, and the chat\u2019s history still names it', async () => {
    const w = await world(['A', 'B']);
    const [A, B] = w.devs;
    const gone = A.svc.status().deviceId;
    const dropped = vi.fn();
    bindMeshWatcher({ show: async () => ({ ok: false, reason: 'no-window' }), close: () => undefined, dropCardsOf: dropped });
    await W.stop('A');
    await B.svc.removeDevice(gone);
    await W.elapse(30_000, 2_000);
    expect(dropped).toHaveBeenCalledWith(gone);
    expect(await press(() => new MeshDevicesUi(B.svc).continueHere({ chatId: w.chat }))).toMatchObject({ ok: true });
    expect((await B.svc.moveMarks(w.chat))[0]?.words).toMatch(/^Continued on B\. If A was mid-reply/);
  }, 300_000);
});

describe('two computers left', () => {
  it('both continue the removed computer\'s chat at the same moment: it ends on one of them', async () => {
    const w = await world(['A', 'B', 'C']);
    const [A, B, C] = w.devs;
    await W.stop('A');
    await B.svc.removeDevice(A.svc.status().deviceId);
    await W.elapse(30_000, 2_000);
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [C.svc.status().deviceId];
    (C.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    await press(() => Promise.all([new MeshDevicesUi(B.svc).continueHere({ chatId: w.chat }), new MeshDevicesUi(C.svc).continueHere({ chatId: w.chat })]));
    await W.inSync(60_000); await W.elapse(30_000, 2_000);
    const host = async (d: Dev): Promise<string | undefined> => (await d.svc.chats(w.chat))[0]?.hostDevice;
    expect(await host(B)).toBe(await host(C));
    expect([B.svc.status().deviceId, C.svc.status().deviceId]).toContain(await host(B));
    expect(await lines(B, w.chat)).toBeGreaterThan(2);
  }, 300_000);
});
