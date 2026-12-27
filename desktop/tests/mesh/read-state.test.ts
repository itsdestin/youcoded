// Read / unread and the red dot, between two REAL mesh services (in-memory relay, virtual clock): they travel as per-chat settings (mesh/read-state.ts).
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { makeChat, chatOf } from './join-chats';
import { noteRead, noteReply, noteWaits, readState } from '../../src/main/mesh/read-state';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const CHAT = chatOf(1);

const svc = (n: string) => W.devs[n].svc;
const state = async (n: string) => readState(await svc(n).settingsOf(CHAT));
const row = async (n: string) => (await svc(n).chats()).find((c) => c.chatId === CHAT);
const unreadAt = async (n: string): Promise<number | null> => (await state(n)).unread?.at ?? null;
const until = (cond: () => Promise<boolean>, what: string): Promise<unknown> => W.until(cond, what, 60_000);

async function twoDevices(): Promise<void> {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await until(async () => svc('A').status().rosterCount >= 3 && svc('B').status().rosterCount >= 3, 'both know both');
  await makeChat({ devs: new Map(Object.entries(W.devs)), get: svc } as unknown as Parameters<typeof makeChat>[0], 'A', 1);
  await until(async () => !!(await row('B')), 'B lists the chat');
}

describe('read and unread', () => {
  it('a reply finished on one device is unread on both, and reading it on the other clears both', async () => {
    await twoDevices();
    expect((await row('B'))!.unread).toBeUndefined();
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 1000 });
    await until(async () => (await row('B'))?.unread?.kind === 'reply', 'B shows it unread');
    expect((await row('A'))!.unread).toEqual({ kind: 'reply', at: 1000 });
    await noteRead(svc('B'), CHAT);
    await until(async () => (await unreadAt('A')) === null, 'A shows it read');
    expect((await row('A'))!.unread).toBeUndefined();
    expect((await row('B'))!.unread).toBeUndefined();
  }, 180_000);

  it('a notice keeps its words, and reading with nothing unread writes nothing', async () => {
    await twoDevices();
    const before = await svc('B').settingTimesOf(CHAT);
    await noteRead(svc('B'), CHAT);
    expect(await svc('B').settingTimesOf(CHAT)).toEqual(before);
    await noteReply(svc('A'), CHAT, { kind: 'note', label: 'Checkpoint reached', at: 1000 });
    await until(async () => (await state('B')).unread?.label === 'Checkpoint reached', 'B has the words');
    await noteRead(svc('B'), CHAT);
    const read = (await svc('B').settingTimesOf(CHAT)).readTo;
    await noteRead(svc('B'), CHAT);
    expect((await svc('B').settingTimesOf(CHAT)).readTo).toBe(read);
  }, 180_000);

  it('a reading does not clear a reply that device had not received, and an older reading does not bring a newer one back', async () => {
    await twoDevices();
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 1000 });
    await until(async () => (await unreadAt('B')) === 1000, 'B has the first');
    // B, cut off before the second reply, reads the first
    W.devs.B.carrier.setOnline(false);
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 2000 });
    expect(await unreadAt('B')).toBe(1000);
    await noteRead(svc('B'), CHAT);
    W.devs.B.carrier.setOnline(true);
    await until(async () => (await unreadAt('B')) === 2000, 'the second stays unread on B');
    expect(await unreadAt('A')).toBe(2000);
    // cut off again: A gets a third and reads it; B then reads the second, a later reading of an older reply
    W.devs.B.carrier.setOnline(false);
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 3000 });
    await noteRead(svc('A'), CHAT);
    expect(await unreadAt('B')).toBe(2000);
    await W.elapse(60_000, 5_000);   // B reads a while later, by the clock
    await noteRead(svc('B'), CHAT);
    W.devs.B.carrier.setOnline(true);
    const has3 = async (n: string): Promise<boolean> => String((await svc(n).settingsOf(CHAT)).unread).includes('3000');
    await until(async () => (await has3('B')) && (await has3('A')), 'B caught up');
    await W.elapse(30_000, 5_000); await W.inSync();
    expect(await unreadAt('A')).toBeNull();
    expect(await unreadAt('B')).toBeNull();
  }, 180_000);

  it('a device that was off does not bring read replies back', async () => {
    await twoDevices();
    await W.stop('B');
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 1000 });
    await noteRead(svc('A'), CHAT);
    await W.boot('B');
    await until(async () => (await svc('B').settingsOf(CHAT)).readTo !== undefined, 'B catches up');
    expect(await unreadAt('B')).toBeNull();
    expect(await unreadAt('A')).toBeNull();
  }, 180_000);

  it('a reply is unread even when the computer now running the chat has a slower clock', async () => {
    await twoDevices();
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 5000 });
    await noteRead(svc('A'), CHAT);
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: 10 });
    expect(await unreadAt('A')).toBe(5001);
  }, 180_000);

  it('a computer whose clock was a year ahead leaves no reply stuck read or unread', async () => {
    await twoDevices();
    const year = Date.now() + 365 * 24 * 3600_000;
    await noteReply(svc('A'), CHAT, { kind: 'reply', at: year });
    await until(async () => (await unreadAt('B')) === year, 'B has it');
    await noteRead(svc('B'), CHAT);
    await until(async () => (await unreadAt('A')) === null, 'read');
    for (let i = 0; i < 2; i++) {   // replies with a right clock afterwards
      await noteReply(svc('A'), CHAT, { kind: 'reply', at: Date.now() });
      await until(async () => (await unreadAt('B')) !== null, 'unread again');
      await noteRead(svc('B'), CHAT);
      await until(async () => (await unreadAt('A')) === null && (await unreadAt('B')) === null, 'read again');
    }
  }, 180_000);

  it("the running computer's red dot shows on the other, and goes when it goes", async () => {
    await twoDevices();
    await noteWaits(svc('A'), CHAT, 'needs-you');
    await until(async () => (await row('B'))?.waits === 'needs-you', 'B shows it');
    await noteWaits(svc('A'), CHAT, null);
    await until(async () => (await row('B'))?.waits === undefined, 'B drops it');
  }, 180_000);
});
