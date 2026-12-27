// "Laptop was added by Phone" / "removed by": what each device is told about a change it did not make (service.deviceNotices, devices-ui notices),
// against REAL services and the stand-in relay. Who did it is the entry's signer; the doer, the removed device and a newly joined device are told nothing.
import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, verifyRosterLog } from '../../src/main/mesh/crypto/roster';
import { cc } from './support/store/fixtures';
import { FakeRelay } from './fake-relay';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

const live: Array<{ stop(): Promise<void> }> = [];
let relay: FakeRelay;
afterEach(async () => { while (live.length) await live.pop()!.stop(); await relay?.close(); });
const mk = async (name: string, reuseDir?: string) => {
  const dir = reuseDir ?? tmp(`dn-${name}-`);
  const svc = new MeshService({ userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: name, platform: 'linux', log: () => undefined, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000, removeWaitMs: 3000 });
  await svc.start();
  const handle = { stop: () => svc.stop() };
  live.push(handle);
  return { svc, ui: new MeshDevicesUi(svc), dir, handle };
};
type D = Awaited<ReturnType<typeof mk>>;
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> => {
  // WHY the monotonic clock: a laptop that sleeps mid-run makes Date.now() leap, and a hang guard on it fires at once (tests/setup-fake-suspend.ts)
  const t0 = performance.now();
  while (!(await cond())) { if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); }
};
const idOf = (d: D): string => d.svc.status().deviceId;
const first = async (name = 'Alpha'): Promise<D> => {
  relay = await new FakeRelay().ready();
  const A = await mk(name);
  await A.svc.createSet(); await A.svc.openRelay();
  await until(() => A.svc.status().relay === 'ready', 'relay');
  return A;
};
/** The person at the new device: compares the number and says it matches. */
async function confirmOnNew(joiner: { ui: MeshDevicesUi }): Promise<void> {
  await until(async () => ['confirm', 'combine'].includes((await joiner.ui.state()).joining?.stage ?? ''), 'the new device is asked');
  expect(joiner.ui.joinDecide(true, (await joiner.ui.state()).joining!.number)).toEqual({ ok: true });
}
/** `host` adds `joiner` through the screens' own calls. */
async function pair(host: D, joiner: D): Promise<void> {
  expect((await host.ui.addOpen()).ok).toBe(true);
  expect((await joiner.ui.join((await host.ui.state()).hosting!.code)).ok).toBe(true);
  await until(async () => (await host.ui.state()).hosting?.stage === 'asking', 'the question');
  const h = (await host.ui.state()).hosting!;
  expect((await host.ui.addDecide(true, { id: h.id!, number: h.number! })).ok).toBe(true);
  await until(async () => !!(await joiner.ui.state()).joining?.number, 'the number is shown on the new device');
  expect((await joiner.ui.state()).joining!.hostName, 'the new device is told who it pairs with').toBe(host.svc.selfName());
  await confirmOnNew(joiner);
  await until(async () => (await joiner.ui.state()).joining?.stage === 'done', 'joined');
  joiner.ui.joinCancel(); host.ui.addClose();
  await until(() => joiner.svc.status().relay === 'ready', 'joiner on the relay');
}
const line = (n: { kind: string; name: string; byName: string }): string => `${n.kind}:${n.name}<-${n.byName}`;
const summary = async (d: D): Promise<string[]> => (await d.svc.deviceNotices()).map(line);

describe('who is told about an added device', () => {
  it('the other devices are told "added by" the device that signed it; the adder, the new device and a device that joined after it are not', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B);
    expect(await summary(A)).toEqual([]);           // A did it
    expect(await summary(B)).toEqual([]);           // B is the new one, and A's history before it is not news to it
    await pair(B, C);                               // B (not the first device) adds C
    await until(async () => (await summary(A)).length === 1, 'A hears of C');
    expect(await summary(A)).toEqual(['added:Charlie<-Bravo']); // named by the signer, B
    expect((await A.svc.deviceNotices())[0].by).toBe(idOf(B));
    expect(await summary(B)).toEqual([]);           // B did it
    expect(await summary(C)).toEqual([]);           // C is new: Alpha's and Bravo's admission is history it joined into
  }, 60_000);

  it('an entry whose signer field is changed to another device is refused, so a paired device cannot make a notice name someone else', () => {
    const A = generateIdentity(); const B = generateIdentity(); const C = generateIdentity();
    const g = makeGenesisEntry(A, 'Alpha', 'linux', 1);
    const addB = makeAddEntry(A, { name: 'Bravo', platform: 'linux', signKey: B.signKey, agreeKey: B.agreeKey }, [g.id], 2);
    const byB = makeAddEntry(B, { name: 'Charlie', platform: 'linux', signKey: C.signKey, agreeKey: C.agreeKey }, [addB.id], 3);
    expect(() => verifyRosterLog([g, addB, byB])).not.toThrow();
    expect(() => verifyRosterLog([g, addB, { ...byB, device: A.deviceId }])).toThrow(); // "A added C" is not something B can write
  });
});

describe('who is told about a removed device', () => {
  it('the others are told "removed by" the device that signed it; the remover and the removed device are not told, and nothing says anything about the removed device itself', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B); await pair(A, C);
    await until(async () => (await summary(B)).length === 1, 'B hears of C');
    await B.svc.ackDeviceNotices((await B.svc.deviceNotices()).map((n) => n.key)); // B was told about C being added; only the removal is under test
    expect((await A.svc.removeDevice(idOf(C)))).toBeDefined();
    await until(async () => (await summary(B)).length === 1, 'B hears of the removal');
    expect(await summary(B)).toEqual(['removed:Charlie<-Alpha']);
    expect(await summary(A)).toEqual([]);           // A did it
    await until(() => C.svc.removedHere() || C.svc.status().relayRefusesListedDevice, 'C learns it was removed', 15_000);
    expect((await C.svc.deviceNotices()).filter((n) => n.kind !== 'removed-here')).toEqual([]);           // the removed device has its own treatment (the one removed-here notice, once it has checked its removal), never the others' notices
  }, 60_000);

  it('a device added and removed before another device heard of either is told only that it was removed', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B);
    await B.handle.stop();
    await pair(A, C);
    await A.svc.removeDevice(idOf(C));
    const B2 = await mk('Bravo', B.dir);
    // WHY wait for the removal itself, not for "any notice": the device list arrives from the relay entry by entry, so for a moment Bravo may know only the addition of Charlie and be told "added".
    // What is promised is where it ends: once the removal has arrived, the addition is not told at all, only the removal.
    await until(async () => (await summary(B2)).some((n) => n.startsWith('removed:')), 'Bravo learns of the removal on coming back');
    expect(await summary(B2)).toEqual(['removed:Charlie<-Alpha']);
  }, 60_000);
});

describe('a device that was offline', () => {
  it('shows what it missed when it next learns of it', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B);
    await B.handle.stop();
    await pair(A, C);
    const B2 = await mk('Bravo', B.dir);
    await until(async () => (await summary(B2)).length > 0, 'Bravo learns on coming back');
    expect(await summary(B2)).toEqual(['added:Charlie<-Alpha']);
  }, 60_000);

  it('a notice not yet acknowledged is shown again after a restart, and one acknowledged never is', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie'); const E = await mk('Echo');
    await pair(A, B); await pair(A, C);
    await until(async () => (await summary(B)).length === 1, 'B hears of C');
    await B.handle.stop();
    const B2 = await mk('Bravo', B.dir);
    expect(await summary(B2)).toEqual(['added:Charlie<-Alpha']); // not acknowledged before the restart: still there (a crash between showing and acknowledging shows it once more)
    await B2.svc.ackDeviceNotices((await B2.svc.deviceNotices()).map((n) => n.key));
    await pair(A, E);
    await until(async () => (await summary(B2)).length === 1, 'B hears of E');
    expect(await summary(B2)).toEqual(['added:Echo<-Alpha']);    // only the new one
    await B2.svc.ackDeviceNotices((await B2.svc.deviceNotices()).map((n) => n.key));
    await B2.handle.stop();
    const B3 = await mk('Bravo', B.dir);
    expect(await summary(B3)).toEqual([]);                        // acknowledged: never again, even after a restart
  }, 90_000);

  it('an interrupted write of the acknowledgement leaves the earlier list whole, so a notice is shown once more and never lost', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B); await pair(A, C);
    await until(async () => (await summary(B)).length === 1, 'B hears of C');
    const file = path.join(B.dir, 'mesh', 'devices-shown.json');
    // a kill part-way through writeFileDurable leaves only a temp file next to the old one (the rename never happened)
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp.1.0`, '[');
    expect(await summary(B)).toEqual(['added:Charlie<-Alpha']);
    expect(fs.existsSync(file)).toBe(false);
  }, 60_000);
});

describe('what the screen layer hands over', () => {
  it('devices added by one device while another was away are ONE notice naming them, and acknowledging names only what is pending', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie'); const E = await mk('Echo');
    await pair(A, B);
    await B.handle.stop();
    await pair(A, C); await pair(A, E);
    const B2 = await mk('Bravo', B.dir);
    await until(async () => (await B2.ui.notices()).flatMap((x) => x.names).length >= 2, 'Bravo hears of both', 30_000);
    const n = await B2.ui.notices();
    expect(n.map((x) => x.kind)).toEqual(['added']);
    expect(n[0].names.sort()).toEqual(['Charlie', 'Echo']);
    expect(n[0].by).toBe('Alpha');
    expect(await B2.ui.ackNotices(['not-a-pending-key', 7])).toEqual({ ok: true });
    expect((await B2.ui.notices()).length).toBe(1);              // nothing pending was named, so nothing changed
    await B2.ui.ackNotices(n[0].keys);
    expect(await B2.ui.notices()).toEqual([]);
  }, 90_000);

  it('says "changed" once per new list of things to show, not at every device-list change', async () => {
    const A = await first(); const B = await mk('Bravo'); const C = await mk('Charlie');
    await pair(A, B);
    expect(await B.ui.noticesChanged()).toBe(false);
    await pair(A, C);
    await until(async () => (await B.svc.deviceNotices()).length === 1, 'B hears of C');
    expect(await B.ui.noticesChanged()).toBe(true);
    expect(await B.ui.noticesChanged()).toBe(false);
  }, 60_000);
});

/** What a removed device learns: A's signed removal of it, handed to it the way the roster exchange would. */
async function learnRemoval(removed: D, from: D): Promise<void> {
  for (const e of from.svc.roster.entries) if (e.kind === 'remove') await removed.svc.roster.append(e);
}

describe('the removed device', () => {
  it('is told ONCE, by the device that signed the removal, shows the not-paired view, and is not told again after Dismiss or a restart', async () => {
    const A = await first(); const B = await mk('Bravo');
    await pair(A, B);
    await A.svc.removeDevice(idOf(B));
    // WHY either: the relay tells Bravo by itself, on its own time. Requiring "nothing yet" failed whenever a busy machine let it arrive first (reproduced by waiting here).
    // Before it arrives Bravo can name nobody and says nothing; after it, only the one true notice.
    expect([[], ['removed-here:Bravo<-Alpha']]).toContainEqual(await summary(B));
    await learnRemoval(B, A);
    const n = await B.ui.notices();
    expect(n).toEqual([{ keys: [`removed:${idOf(B)}`], kind: 'removed-here', names: ['Bravo'], by: 'Alpha' }]);
    expect((await B.ui.state()).inSet).toBe(false);                 // the existing not-paired view, not a list missing its own row
    expect((await B.ui.state()).devices).toEqual([]);
    await B.handle.stop();
    const B2 = await mk('Bravo', B.dir);
    expect((await B2.ui.notices()).map((x) => x.kind)).toEqual(['removed-here']); // not acknowledged before the restart: shown once more
    await B2.ui.ackNotices(n[0].keys);                              // Dismiss
    expect(await B2.ui.notices()).toEqual([]);
    await B2.handle.stop();
    const B3 = await mk('Bravo', B.dir);
    expect(await B3.ui.notices()).toEqual([]);                      // never again
    expect((await B3.ui.state()).inSet).toBe(false);
  }, 60_000);

  it('a device that removed ITSELF is told nothing, and nobody is told it was removed by itself', async () => {
    const A = await first(); const B = await mk('Bravo');
    await pair(A, B);
    await B.svc.removeDevice(idOf(B));
    expect(await summary(B)).toEqual([]);
    await learnRemoval(A, B);
    expect(await summary(A)).toEqual([]);
  }, 60_000);

  it('still lists the chats it holds, locally, after it was removed (and the others keep theirs)', async () => {
    const W = serviceWorld(['A', 'B']);
    try {
      const A = await W.boot('A'); const B = await W.boot('B');
      await A.svc.createSet(); await A.svc.openRelay();
      await W.pair('A', 'B');
      await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
      const id = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
      const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), Buffer.concat([cc.user('question 1', { sessionId: id }), cc.block('m1b', 'end_turn', 'text', { sessionId: id }), cc.turnDuration()]));
      await A.svc.chatFeedPoke();
      await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === `claude-code:${id}` && r.lines > 0), 'B holds the chat', 5_000);
      const held = (await B.svc.chats()).find((r) => r.chatId === `claude-code:${id}`)!.lines;
      await A.svc.removeDevice(B.svc.status().deviceId);
      await learnRemoval({ svc: B.svc } as D, { svc: A.svc } as D);
      expect(B.svc.removedHere()).toBe(true);
      const after = (await B.svc.chats()).find((r) => r.chatId === `claude-code:${id}`);
      expect(after?.lines).toBe(held);                              // what it holds is still listed here
    } finally { await W.stopAll(); }
  }, 120_000);
});
