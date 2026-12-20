// Super-host, one holder: the role is ONE statement for the whole set. Real MeshServices over the in-memory relay on a virtual clock (service-world.ts).
// What is proved: making a device the super-host moves the role and the old holder stops by itself (also when it was off during the move), a race has one winner everywhere,
// stopping leaves none, every refusal is by name and writes nothing, and a rename is cleaned, limited and seen by the others.
import { afterEach, describe, expect, it } from 'vitest';
import { MeshService, MAX_RENAME_CHARS } from '../../src/main/mesh/service';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

async function threeDevices(extra: Record<string, Parameters<ReturnType<typeof serviceWorld>['boot']>[1]> = {}) {
  W = serviceWorld(['A', 'B', 'C'], { keeperPath: true });
  const A = await W.boot('A', extra.A); const B = await W.boot('B', extra.B); const C = await W.boot('C', extra.C);
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 5), 'everyone knows everyone', 120_000);
  return { A, B, C };
}
const idOf = (d: Dev): string => d.svc.status().deviceId;
const everyoneSays = (ds: Dev[], id: string | null): boolean => ds.every((d) => d.svc.superHostId() === id);

describe('moving the role', () => {
  it('making a device the super-host names it everywhere; making another one moves the role, and the old holder stops by itself and says so', async () => {
    const saved: Record<string, boolean[]> = { A: [], B: [] };
    const { A, B, C } = await threeDevices({ A: { onSuperHostChange: (on) => { saved.A.push(on); } }, B: { onSuperHostChange: (on) => { saved.B.push(on); } } });
    expect(everyoneSays([A, B, C], null)).toBe(true);
    expect(await A.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(A)), 'everyone names A', 60_000);
    expect(A.svc.holdsRole()).toBe(true); expect(B.svc.holdsRole()).toBe(false);
    expect(B.svc.keepers()).toEqual([idOf(A)]);
    expect(A.svc.status().keeper).toBe(true);
    // the older per-device marker is kept in step for builds that do not know the new statement
    expect(A.svc.roster.activeDevices().find((d) => d.deviceId.toString('hex') === idOf(A))?.keeper).toBe(true);

    expect(await B.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(B)) && !A.svc.holdsRole(), 'the role moved to B and A stopped', 60_000);
    expect(B.svc.holdsRole()).toBe(true);
    expect(A.svc.status().keeper).toBe(false);
    // exactly one super-host in every device's list, and the old holder told the app to forget its setting
    for (const d of [A, B, C]) expect(d.svc.keepers()).toEqual([idOf(B)]);
    expect(saved.A).toEqual([true, false]);
    expect(saved.B).toEqual([true]);
    await W.until(() => !A.svc.roster.activeDevices().find((d) => d.deviceId.toString('hex') === idOf(A))?.keeper, 'A took its old marker down', 60_000);
    expect(A.svc.catchingUp()).toBe(false);
  }, 300_000);

  it('an old holder that was off during the move stops by itself when it comes back', async () => {
    const saved: boolean[] = [];
    const { A, B, C } = await threeDevices();
    expect(await A.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(A)), 'everyone names A', 60_000);
    await W.stop('A');
    expect(await B.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([B, C], idOf(B)), 'the others name B', 60_000);
    // A starts again from its own folder with its saved "I am the super-host" (the `keeper` option) and has not heard of the move
    const A2 = await W.boot('A', { keeper: true, onSuperHostChange: (on) => { saved.push(on); } });
    // (it may already have caught up by the time boot returns; either way it ends as a non-holder)
    await W.until(() => !A2.svc.holdsRole() && A2.svc.superHostId() === idOf(B), 'A saw the newer statement and stopped', 120_000);
    expect(saved).toContain(false);
    expect(A2.svc.status().keeper).toBe(false);
  }, 300_000);

  it('two devices making themselves the super-host at once end with one winner, the same on every device', async () => {
    const { A, B, C } = await threeDevices();
    await Promise.all([A.svc.makeSuperHost(), B.svc.makeSuperHost()]);
    await W.until(() => { const ids = [A, B, C].map((d) => d.svc.superHostId()); return ids[0] !== null && ids.every((x) => x === ids[0]) && [A, B].filter((d) => d.svc.holdsRole()).length === 1; }, 'one winner everywhere and the loser stopped', 120_000);
    const winner = A.svc.superHostId() as string;
    expect([idOf(A), idOf(B)]).toContain(winner);
    expect([A, B].find((d) => d.svc.holdsRole())).toBeDefined();
    expect(([A, B].find((d) => d.svc.holdsRole()) as Dev).svc.status().deviceId).toBe(winner);
  }, 300_000);

  it('stopping leaves no super-host; only the holder may stop; another device can then take it', async () => {
    const { A, B, C } = await threeDevices();
    expect(await B.svc.stopSuperHost()).toEqual({ ok: false, reason: 'not-holder' });
    expect(await A.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(A)), 'everyone names A', 60_000);
    expect(await B.svc.stopSuperHost()).toEqual({ ok: false, reason: 'not-holder' });
    expect(await A.svc.stopSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], null), 'nobody is the super-host', 60_000);
    expect(A.svc.holdsRole()).toBe(false);
    expect(await C.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(C)), 'everyone names C', 60_000);
  }, 300_000);

  it('making the super-host again from the holder writes nothing new', async () => {
    const { A } = await threeDevices();
    expect(await A.svc.makeSuperHost()).toEqual({ ok: true });
    await W.quiet();
    const before = A.svc.status().rosterCount;
    expect(await A.svc.makeSuperHost()).toEqual({ ok: true });
    await W.quiet();
    expect(A.svc.status().rosterCount).toBe(before);
  }, 300_000);
});

describe('refusals, each by name, nothing written', () => {
  it('a phone never holds the role', async () => {
    W = serviceWorld(['P'], {});
    const P = await W.boot('P', { platform: 'android' });
    await P.svc.createSet();
    const before = P.svc.status().rosterCount;
    expect(await P.svc.makeSuperHost()).toEqual({ ok: false, reason: 'phone' });
    expect(P.svc.status().rosterCount).toBe(before);
    expect(P.svc.holdsRole()).toBe(false);
  });
  it('a device that is not in a set yet is refused', async () => {
    W = serviceWorld(['N'], {});
    const N = await W.boot('N');
    expect(await N.svc.makeSuperHost()).toEqual({ ok: false, reason: 'not-in-set' });
    expect(await N.svc.stopSuperHost()).toEqual({ ok: false, reason: 'not-in-set' });
    expect(await N.svc.renameThisDevice('Name')).toEqual({ ok: false, reason: 'not-in-set' });
  });
  it('a device without the chat store is refused', async () => {
    W = serviceWorld(['S'], {});
    const S = await W.boot('S', { replicator: false });
    await S.svc.createSet();
    expect(await S.svc.makeSuperHost()).toEqual({ ok: false, reason: 'no-chat-store' });
  });
  it('a computer whose key is not held by a real secret store is refused in a normal build', async () => {
    const svc = new MeshService({
      userData: tmp('no-store-'), testMode: false, deviceName: 'X', platform: 'linux', log: () => undefined, replicator: true,
      sealer: { kind: 'insecure-test-file', seal: (b) => b, open: (b) => b },
    });
    expect(await svc.makeSuperHost()).toEqual({ ok: false, reason: 'no-secret-store' });
  });
});

describe('a holder that is removed', () => {
  it('stops acting as the super-host at once, tells the app to switch the role off, and starts a new set without it', async () => {
    const saved: boolean[] = [];
    const { A, B, C } = await threeDevices({ B: { onSuperHostChange: (on) => { saved.push(on); } } });
    expect(await B.svc.makeSuperHost()).toEqual({ ok: true });
    await W.until(() => everyoneSays([A, B, C], idOf(B)), 'everyone names B', 60_000);
    expect(B.svc.holdsRole()).toBe(true);
    await A.svc.removeDevice(idOf(B));
    await W.until(() => B.svc.removedHere(), 'B learns it was removed', 60_000);
    // WHY: before the fix the role stayed on, so the tray, the login entry and the keep-awake outlived the removal
    expect(B.svc.holdsRole()).toBe(false);
    expect(B.svc.status().keeper).toBe(false);
    expect(saved).toEqual([true, false]);
    await B.svc.forgetRemovedSet();
    expect(B.svc.holdsRole()).toBe(false);
  }, 300_000);
});

describe('a statement naming a device that never agreed', () => {
  it('does not make anyone the holder, and the named device can still withdraw it', async () => {
    const { A, B, C } = await threeDevices();
    // C signs "B is the super-host" without B ever turning the role on
    await (C.svc as unknown as { writeRoleStatement(to: Buffer | null): Promise<void> }).writeRoleStatement(Buffer.from(idOf(B), 'hex'));
    await W.until(() => B.svc.roster.superHostEntry()?.to === idOf(B) && A.svc.roster.superHostEntry()?.to === idOf(B), 'the statement reached everyone', 60_000);
    for (const d of [A, B, C]) { expect(d.svc.superHostId()).toBe(null); expect(d.svc.keepers()).toEqual([]); }
    expect(B.svc.holdsRole()).toBe(false);
    expect(await B.svc.stopSuperHost()).toEqual({ ok: true });
    await W.until(() => A.svc.roster.superHostEntry()?.to === null, 'the withdrawal reached A', 60_000);
  }, 300_000);
});

describe('renaming this device', () => {
  it('the new name is cleaned and the other devices see it', async () => {
    const { A, B } = await threeDevices();
    expect(await A.svc.renameThisDevice('  Study\u0007 PC​  ')).toEqual({ ok: true, name: 'Study PC' });
    const nameOnB = (): string | undefined => B.svc.roster.activeDevices().find((d) => d.deviceId.toString('hex') === idOf(A))?.name;
    await W.until(() => nameOnB() === 'Study PC', 'B sees the new name', 60_000);
  }, 300_000);
  it('an empty name and one over the limit are refused; exactly the limit is allowed; the same name writes nothing', async () => {
    const { A } = await threeDevices();
    const before = A.svc.status().rosterCount;
    expect(await A.svc.renameThisDevice('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(await A.svc.renameThisDevice('​​')).toEqual({ ok: false, reason: 'empty' });
    expect(await A.svc.renameThisDevice('x'.repeat(MAX_RENAME_CHARS + 1))).toEqual({ ok: false, reason: 'too-long' });
    expect(A.svc.status().rosterCount).toBe(before);
    expect(await A.svc.renameThisDevice('x'.repeat(MAX_RENAME_CHARS))).toMatchObject({ ok: true });
    const after = A.svc.status().rosterCount;
    expect(after).toBe(before + 1);
    expect(await A.svc.renameThisDevice('x'.repeat(MAX_RENAME_CHARS))).toMatchObject({ ok: true });
    expect(A.svc.status().rosterCount).toBe(after);
  }, 300_000);
});
