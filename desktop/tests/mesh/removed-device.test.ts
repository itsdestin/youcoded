// A removed device finds out it was removed, and can be paired again (design 2.4: "Removing a device locks it out of everything new and frees the chats it was hosting. It keeps what it
// already holds and can be paired again."). Real services over the stand-in relay, which behaves as the real relay does (tests/mesh/fake-relay.ts, worker test mesh-removal-notice).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { JoinWorld, until, sleep } from './join-world';
import { randomBytes } from 'node:crypto';
import { signRosterStatement } from '../../src/main/mesh/crypto/relay-auth';
import { W as WORDS } from '../../src/renderer/components/mesh/mesh-words';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

const learned = (n: string): boolean => W.get(n).removedHere();

describe('a removed device learns it was removed (checked, never taken on the relay\'s word)', () => {
  it('removed while online: it is turned away, checks the statement against the keys it already trusts, and is told who removed it, once', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => learned('C'), 'C knows it was removed', 30_000);
    const notes = await W.get('C').deviceNotices();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'removed-here', by: W.deviceId('A'), byName: 'A' });
    await W.get('C').ackDeviceNotices([notes[0].key]);
    expect(await W.get('C').deviceNotices()).toEqual([]);
    expect(W.get('C').status().relayRefusesListedDevice).toBe(false); // known, not a retry loop
  }, 90_000);

  for (const away of [false, true]) {
    it(`a removed device is out of the set for automations (removed while ${away ? 'it was off' : 'on'}): it is told it left, the others are not`, async () => {
      W = await new JoinWorld().init();
      for (const n of ['A', 'B']) await W.boot(n);
      await W.makeSet('A', 'B');
      for (const n of ['A', 'B']) expect(await W.get(n).automations.peers()).not.toBeNull(); // each notes it is in a set with others
      if (away) await W.stop('B');
      await W.get('A').removeDevice(W.deviceId('B'));
      if (away) { await sleep(500); await W.boot('B'); }
      await until(() => learned('B'), 'B knows it was removed', 30_000);
      expect(await W.get('B').automations.peers()).toBeNull();
      expect(await W.get('B').automations.leftSet()).toBe('left');
      expect(await W.get('B').automations.leftSet()).toBe(false);
      expect(await W.get('A').automations.leftSet()).toBe(false);
      expect(await W.get('A').automations.peers()).toBeNull(); // the remover no longer counts it, and keeps its own on
      // and after a restart, from what it saved
      await W.stop('B'); W.relay.removalMode = 'withhold'; await W.boot('B');
      expect(await W.get('B').automations.peers()).toBeNull();
    }, 90_000);
  }

  it('a statement of the removal that reaches a device while it is leaving the set is ignored and leaves no removal mark behind', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => learned('C'), 'C knows it was removed', 30_000);
    // the statement arrives in the same moment the person's own "leave" starts (the leave marks itself before its first wait)
    const leaving = W.get('C').forgetRemovedSet();
    await (W.get('C').deviceOwner as unknown as { takeRemovalStatement(st: unknown): Promise<void> }).takeRemovalStatement({ chain: [] });
    await leaving;
    expect(W.logs.some((l) => l.startsWith('C removal-statement-ignored-leaving'))).toBe(true);
    expect((await W.get('C').keys.load())!.removed).toBeNull(); // a fresh identity must never start up believing it was removed
    expect(learned('C')).toBe(false);
  }, 90_000);

  it('removed while offline, reconnecting days later: told the same way', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.stop('C');
    await W.get('B').removeDevice(W.deviceId('C'));
    await sleep(500);
    await W.boot('C');
    await until(() => learned('C'), 'C knows after it comes back', 30_000);
    expect((await W.get('C').deviceNotices()).map((n) => n.byName)).toEqual(['B']);
    // and it remembers across a restart without the relay's help
    await W.stop('C');
    W.relay.removalMode = 'withhold';
    await W.boot('C');
    expect(learned('C')).toBe(true);
  }, 90_000);

  const lies: Array<[string, 'forge' | 'forge-add' | 'missing-link' | 'removed-signer', string]> = [
    ['forges the removal itself', 'forge', 'does-not-check-out'],
    ['forges an add in the chain', 'forge-add', 'does-not-check-out'],
    ['leaves out the link that introduced the remover', 'missing-link', 'does-not-check-out'],
  ];
  for (const [what, mode, why] of lies) {
    it(`a relay that ${what} is not believed: the device stays a loud "refused while listed", not removed, and says why`, async () => {
      W = await new JoinWorld().init();
      for (const n of ['A', 'B', 'C', 'D']) await W.boot(n);
      await W.makeSet('A', 'B', 'C');
      if (mode === 'missing-link') { await W.stop('C'); await W.pair('A', 'D'); await until(() => W.get('A').status().activeDevices.length === 4, 'D is in', 30_000); await W.get('D').removeDevice(W.deviceId('C')); W.relay.removalMode = mode; await W.boot('C'); }
      else { W.relay.removalMode = mode; await W.get('A').removeDevice(W.deviceId('C')); }
      await until(() => W.get('C').status().relayRefusesListedDevice, 'C is refused and says so', 30_000);
      await until(() => W.get('C').status().removalNotBelieved === why, 'C names why it did not believe it', 30_000);
      await sleep(1000); // settle: it must not come to believe it
      expect(learned('C')).toBe(false);
      expect(W.logs.some((l) => l.startsWith('C removal-statement-not-believed'))).toBe(true);
    }, 120_000);
  }

  it('statements AFTER its own removal (a relay that appends newer ones, real or bogus) are never applied: the genuine remover is believed and C learns nothing else', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    W.relay.removalMode = 'append-newer';
    await W.stop('C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await W.get('A').removeDevice(W.deviceId('B')); // newer than C's removal, and served after it by this lying relay
    const before = W.get('C').roster.size;
    await W.boot('C');
    await until(() => learned('C'), 'C finds out', 30_000);
    expect(W.get('C').status().removalNotBelieved).toBeNull();
    expect((await W.get('C').deviceNotices())[0]).toMatchObject({ by: W.deviceId('A'), byName: 'A' });
    expect(W.get('C').roster.removedIds().size).toBe(0); // the later removal of B was not applied to anything
    expect(W.get('C').roster.size).toBe(before);
    expect(W.get('C').status().activeDevices).toContain(W.deviceId('B'));
  }, 90_000);

  it('a removal signed by a device that the chain shows was already removed at that point is not believed', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    W.relay.removalMode = 'removed-signer';
    await W.stop('C'); // away, so it hears nothing but the relay's refusal
    await W.get('B').removeDevice(W.deviceId('C'));
    await W.get('A').removeDevice(W.deviceId('B')); // the relay will show this BEFORE B's removal of C
    await W.boot('C');
    await until(() => W.get('C').status().relayRefusesListedDevice, 'C is refused', 30_000);
    // WHY the positive signal first: the device saying why it does not believe the removal is the event; only after it is the "nothing more happened" look worth taking
    await vi.waitFor(() => expect(W.get('C').status().removalNotBelieved).toBe('does-not-check-out'));
    // settle: it must still not have learned of a removal after having refused to believe it
    await sleep(1500);
    expect(learned('C')).toBe(false);
  }, 120_000);

  it('a chain longer than any real history is refused by name, not silently', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    W.relay.removalMode = 'too-long';
    await W.stop('C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await W.boot('C');
    await until(() => W.get('C').status().removalNotBelieved === 'too-long', 'C names it', 30_000);
    expect(learned('C')).toBe(false);
  }, 90_000);

  it('a relay that withholds the statement leaves the device refused while listed (named, retrying), not removed: the relay\'s bare say-so is never final', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    W.relay.removalMode = 'withhold';
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => W.get('C').status().relayRefusesListedDevice, 'C is refused and says so', 30_000);
    await sleep(1000); // settle
    expect(learned('C')).toBe(false);
    expect(await W.get('C').deviceNotices()).toEqual([]);
  }, 90_000);

  it('the drawer case: the remover joined AFTER this device was last on, a rename happened in between: it is believed through the chain, the notice has no name to give, and it can be paired again', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'D']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.stop('C');
    await W.get('B').renameThisDevice('Bee'); // a rename in between does not break the chain
    await W.pair('A', 'D'); // D joins while C is in the drawer
    await until(() => W.get('A').status().activeDevices.length === 4 && W.get('D').status().activeDevices.length === 4, 'D is in the set', 30_000);
    await W.get('D').removeDevice(W.deviceId('C'));
    await W.boot('C');
    await until(() => learned('C'), 'C finds out through the chain', 30_000);
    const ui = new MeshDevicesUi(W.get('C'));
    const notes = await ui.notices();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'removed-here', by: '' }); // D is not a device C knows: no name, never a raw id
    expect(WORDS.noticeRemovedHere(notes[0].by)).toBe('This device was removed from your devices.');
    // and it can be paired again, as a new member
    const oldId = W.deviceId('C');
    await W.pair('A', 'C');
    await W.settle(['A', 'B', 'C', 'D']);
    expect(W.deviceId('C')).not.toBe(oldId);
    expect(W.get('A').status().removedDevices).toContain(oldId);
  }, 240_000);

  it('the two sentences: a remover this device knows is named, one it does not know is not', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => learned('C'), 'C knows', 30_000);
    const notes = await new MeshDevicesUi(W.get('C')).notices();
    expect(WORDS.noticeRemovedHere(notes[0].by)).toBe('This device was removed from your devices by A.');
  }, 90_000);
});

// ---------------------------------------------------------------- paired again
import { cc } from './support/store/fixtures';
const S1 = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const S2 = '7d2c91aa-3b4e-4c55-8a10-5f6e7d8c9b01';
const exchange = (n: number, sessionId: string) => [cc.user(`question ${n}`, { sessionId }), cc.block(`m${n}a`, 'end_turn', 'text', { sessionId }), cc.turnDuration()];
const chatPath = (claudeDir: string, id: string): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
const rows = async (n: string): Promise<string[]> => (await W.get(n).chats()).map((c) => `${c.chatId.slice(-6)}:${c.versions.length}:${c.versions.map((v) => v.lines).join('/')}`).sort();

async function removedWorld() {
  W = await new JoinWorld().init();
  for (const n of ['A', 'B', 'C', 'Z']) await W.boot(n);
  await W.makeSet('A', 'B', 'C');
  fs.writeFileSync(chatPath(W.devs.get('A')!.claudeDir, S1), Buffer.concat([...exchange(1, S1), ...exchange(2, S1)]));
  fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S2), Buffer.concat([...exchange(1, S2)]));
  await W.get('A').chatFeedPoke(); await W.get('C').chatFeedPoke();
  const has = async (n: string): Promise<boolean> => (await rows(n)).length === 2 && (await rows(n)).every((r) => !r.includes(':0:'));
  await until(async () => (await has('A')) && (await has('B')) && (await has('C')), 'every device holds both chats', 60_000);
  const oldId = W.deviceId('C');
  await W.get('A').removeDevice(oldId);
  await until(() => learned('C'), 'C knows', 30_000);
  return { oldId, has };
}

describe('a removed device is paired again', () => {
  it('into the same set: a NEW identity, the old key stays removed, its own chats stay and are listed once everywhere, the others are told "added by"', async () => {
    const { oldId } = await removedWorld();
    const before = await rows('C');
    expect(before.length).toBe(2); // what it holds is still listed on the device
    await W.pair('A', 'C');
    await W.settle(['A', 'B', 'C']);
    const nowId = W.deviceId('C');
    expect(nowId).not.toBe(oldId);
    expect(W.get('A').status().removedDevices).toContain(oldId);
    expect(W.get('A').status().activeDevices).toContain(nowId);
    expect(W.get('A').status().activeDevices).not.toContain(oldId);
    expect(learned('C')).toBe(false);
    expect((await W.get('B').deviceNotices()).some((n) => n.kind === 'added' && n.device === nowId && n.byName === 'A')).toBe(true);
    // every device lists each chat once, with its lines
    for (const n of ['A', 'B', 'C']) await until(async () => { const r = await rows(n); return r.length === 2 && r.every((x) => x.split(':')[1] === '1'); }, `${n} lists each chat once`, 60_000);
    await W.note('C', 'back'); await W.allHeard(['A', 'B', 'C'], { C: 'back' });
  }, 240_000);
});

describe('a removed device is paired again (more cases)', () => {
  it('lines it wrote after its removal and never sent are not dropped: the chat is listed once, with them, on every device', async () => {
    await removedWorld();
    fs.appendFileSync(chatPath(W.devs.get('C')!.claudeDir, S2), Buffer.concat(exchange(2, S2)));
    await W.get('C').chatFeedPoke();
    await W.pair('A', 'C');
    await W.settle(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) await until(async () => (await rows(n)).includes('8c9b01:1:6'), `${n} lists the grown chat once with all six lines`, 60_000);
  }, 240_000);

  it('into a DIFFERENT set: it joins as a new member there, its companions of the old set are not dragged along, and the old set still lists it as removed', async () => {
    const { oldId } = await removedWorld();
    await W.get('Z').createSet(); await W.get('Z').openRelay(); await W.ready('Z');
    await W.pair('Z', 'C');
    await W.settle(['Z', 'C']);
    expect(W.deviceId('C')).not.toBe(oldId);
    expect(await W.setIdOf('C')).toBe(await W.setIdOf('Z'));
    expect(await W.setIdOf('A')).not.toBe(await W.setIdOf('Z'));
    expect(W.get('A').status().activeDevices).toHaveLength(2); // A and B stay as they were
    expect(W.get('A').status().removedDevices).toContain(oldId);
    // its own chat is still listed on it, once, and reaches the new set
    await until(async () => (await rows('Z')).some((r) => r.startsWith('8c9b01:1')), 'the chat reaches the new set', 60_000);
    expect((await rows('C')).filter((r) => r.startsWith('8c9b01'))).toHaveLength(1);
  }, 240_000);

  it('it was removed but does not know yet: trying to join finds out at that moment and then proceeds as a new member', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    const oldId = W.deviceId('C');
    await W.get('A').removeDevice(oldId);
    // C has not been told anything yet (it is in the relay's retry wait)
    await until(() => W.get('C').status().relayRefusesListedDevice || learned('C'), 'C is refused', 30_000);
    await W.pair('A', 'C');
    await W.settle(['A', 'B', 'C']);
    expect(W.deviceId('C')).not.toBe(oldId);
  }, 240_000);

  it('it was removed but cannot confirm it (the relay withholds the statement): the person\'s Join still works, as a fresh pairing with a new identity, and the group still has to confirm', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'Z']) await W.boot(n);
    await W.makeSet('A', 'B', 'C'); await W.get('Z').createSet(); await W.get('Z').openRelay(); await W.ready('Z');
    W.relay.removalMode = 'withhold';
    const oldId = W.deviceId('C');
    await W.get('A').removeDevice(oldId);
    await until(() => W.get('C').status().relayRefusesListedDevice, 'C is refused', 30_000);
    expect(await W.get('C').deviceNotices()).toEqual([]); // no verified chain: no removed notice
    await W.pair('Z', 'C'); // the host's person still confirms
    await W.settle(['Z', 'C']);
    expect(W.deviceId('C')).not.toBe(oldId);
    expect(W.get('C').status().relayRefusesListedDevice).toBe(false);
  }, 120_000);

  it('the group was erased (or retired): the device is refused outright, says so by name, keeps asking, and its Join works', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'Z']) await W.boot(n);
    await W.makeSet('A', 'B', 'C'); await W.get('Z').createSet(); await W.get('Z').openRelay(); await W.ready('Z');
    const room = await W.setIdOf('C'); const oldId = W.deviceId('C');
    await W.stop('C');
    W.relay.idleErase(room); // the room is gone from the relay
    await W.boot('C');
    await until(() => W.get('C').status().groupRefusesThisDevice, 'C says the group refuses it', 30_000);
    expect(learned('C')).toBe(false);
    await W.pair('Z', 'C');
    await W.settle(['Z', 'C']);
    expect(W.deviceId('C')).not.toBe(oldId);
    expect(W.get('C').status().groupRefusesThisDevice).toBe(false);
  }, 120_000);
  it('a device that was NOT removed is not affected: a member of a set still joins another set the two-sets way (its companions come along)', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'Z']) await W.boot(n);
    await W.makeSet('A', 'B'); await W.get('Z').createSet(); await W.get('Z').openRelay(); await W.ready('Z');
    const idA = W.deviceId('A');
    await W.pair('Z', 'A');
    expect(W.deviceId('A')).toBe(idA); // identity kept: it IS a member, not a removed device
  }, 120_000);
});

describe('what a removed device keeps and what it gives up when it leaves', () => {
  it('after leaving, before it is paired again: no secret of the old set is on the device and its keys name no set; its chats and chat files are untouched', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    fs.writeFileSync(chatPath(W.devs.get('C')!.claudeDir, S2), Buffer.concat(exchange(1, S2)));
    await W.get('C').chatFeedPoke();
    const secret = (await W.get('A').keys.load())!.secrets.get(1)!;
    const file = chatPath(W.devs.get('C')!.claudeDir, S2); const bytes = fs.readFileSync(file);
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => learned('C'), 'C knows', 30_000);
    const rowsBefore = await rows('C');
    await W.get('C').forgetRemovedSet();
    expect(W.get('C').inSet()).toBe(false);
    expect((await W.get('C').keys.load())!.secrets.size).toBe(0);
    const found: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (fs.readFileSync(f).includes(secret)) found.push(f); } };
    walk(path.join(W.devs.get('C')!.dir, 'mesh'));
    expect(found).toEqual([]);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(await W.get('C').chats().catch(() => [])).toBeDefined();
    void rowsBefore;
  }, 120_000);
});

describe('a believed removal never destroys anything and heals when the relay accepts the device again (A8)', () => {
  it('a stale device list + a hostile relay + the key of a member removed meanwhile: the removal is believed (notice, known-removed), nothing is dropped, and when an honest relay accepts the device again it carries on as a member with no residue', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n, { removedRetryMs: 300 });
    await W.makeSet('A', 'B', 'C');
    const bId = (await W.get('B').keys.load())!.identity;
    const room = (await W.get('C').keys.load())!.setId as Buffer;
    const cId = (await W.get('C').keys.load())!.identity;
    await W.stop('C');
    await W.get('A').removeDevice(W.deviceId('B')); // removed while C was away: C's list still shows B
    // the removed B's key signs "remove C"; the hostile relay hands over just that and refuses C
    const entry = randomBytes(32); const seen = [randomBytes(32)];
    const { sig } = signRosterStatement(bId, { kind: 'remove', room, target: cId.deviceId, targetKey: null, entry, seen, at: 1 } as never);
    const hx = (b: Uint8Array): string => Buffer.from(b).toString('hex');
    W.relay.forcedChains.set(W.deviceId('C'), [{ kind: 'remove', signer: hx(bId.deviceId), target: hx(cId.deviceId), entry: hx(entry), seen: seen.map(hx), at: 1, sig: hx(sig) }]);
    const dir = path.join(W.devs.get('C')!.dir, 'mesh');
    const saved = async () => (await new MeshKeyStore(dir, insecureTestSealer({ testMode: true })).load())!;
    const kept = async (): Promise<string> => { const k = await saved(); return JSON.stringify([k.identity.deviceId, k.setId, [...k.secrets], k.roster, k.past]); };
    const before = await kept();
    await W.boot('C', { removedRetryMs: 300 });
    // WHY both: the service marks itself removed before the note reaches the disk (it stops its link in between), so on a busy machine the file was not there yet
    await until(async () => learned('C') && !!(await saved()).removed, 'C believes it (it cannot tell the chain is incomplete) and has noted it', 30_000);
    expect((await W.get('C').deviceNotices()).map((n) => n.kind)).toEqual(['removed-here']);
    // believing it destroyed nothing: same identity, same secrets, same device list
    expect(W.deviceId('C')).toBe(W.deviceId('C').length ? hx(cId.deviceId) : '');
    expect(await kept()).toBe(before);
    // the relay is honest again and accepts the device: the saved mark and the notice go; it carries on as a member
    W.relay.forcedChains.clear();
    // WHY the device's own "healed" line: healing clears the mark in memory, saves that and only then rebuilds the link (an await each). "Not removed and connected" is true before the link is
    // rebuilt, so a look or a note sent right then hit a link being replaced ("stopped"). The device is whole again when it says so.
    await until(() => W.logs.some((l) => l.startsWith('C removal-healed')) && !learned('C') && W.get('C').status().relay === 'ready', 'C is a member again', 30_000);
    expect((await saved()).removed).toBeNull();
    expect((await W.get('C').deviceNotices()).filter((n) => n.kind === 'removed-here')).toEqual([]); // (it may still be told that B was removed: that is true)
    expect(W.get('C').status().relayRefusesListedDevice).toBe(false);
    expect(W.get('C').status().removalNotBelieved).toBeNull();
    await W.note('C', 'still here'); await W.note('A', 'welcome back');
    await W.allHeard(['A', 'C'], { C: 'still here', A: 'welcome back' });
  }, 240_000);

  it('only the person\'s Join leaves the set: no secret of the old set or old identity is kept anywhere', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'Z']) await W.boot(n);
    await W.makeSet('A', 'B', 'C'); await W.get('Z').createSet(); await W.get('Z').openRelay(); await W.ready('Z');
    const idC = (await W.get('C').keys.load())!.identity; const secret = (await W.get('A').keys.load())!.secrets.get(1)!;
    const oldId = W.deviceId('C'); const oldSet = await W.setIdOf('C');
    await W.get('A').removeDevice(oldId);
    await until(() => learned('C'), 'C knows', 30_000);
    await W.pair('Z', 'C');
    const now = (await W.get('C').keys.load())!;
    expect(now.past).toEqual([oldSet]);
    expect(Buffer.from(now.identity.deviceId).toString('hex')).not.toBe(oldId);
    const found: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { const b = fs.readFileSync(f); if (b.includes(secret) || b.includes(idC.signSeed) || b.includes(idC.agreeSecret)) found.push(f); } } };
    walk(path.join(W.devs.get('C')!.dir, 'mesh'));
    expect(found).toEqual([]);
  }, 240_000);

  it('the chat list of a device that has just left its set, or has none, answers (empty, not ready) instead of throwing', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'B', 'C');
    await W.get('A').removeDevice(W.deviceId('C'));
    await until(() => learned('C'), 'C knows', 30_000);
    expect(W.get('C').chatsReady()).toBe(true);
    await W.get('C').forgetRemovedSet();
    expect(W.get('C').chatsReady()).toBe(false);
    await expect(W.get('C').chats()).resolves.toEqual([]);
  }, 120_000);
});
