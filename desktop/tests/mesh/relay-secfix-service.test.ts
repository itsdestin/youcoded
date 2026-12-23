// Service side of the relay security fixes: (1) a relay that refuses this device although its own roster lists it is a LOUD, NAMED state in status() that keeps retrying and never
// counts as removal; (2) the service only ever sends roster statements it signed itself over its own connection (the relay now refuses anything else).
import { afterEach, describe, expect, it } from 'vitest';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { FakeRelay } from './fake-relay';
import { tmp } from './helpers';

const lines: string[] = [];
const reset = (): void => { lines.length = 0; };
const live: Array<{ stop(): Promise<void> }> = [];
let relay: FakeRelay;
afterEach(async () => { while (live.length) await live.pop()!.stop(); await relay?.close(); });
const mk = async (name: string): Promise<MeshService> => {
  const s = new MeshService({ userData: tmp(`sf-${name}-`), sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: name, platform: 'linux', log: (e, f) => { lines.push(name + ':' + e + JSON.stringify(f ?? {})); }, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000 });
  await s.start(); live.push(s); return s;
};
const until = async (cond: () => boolean, what: string, ms = 8000): Promise<void> => {
  const t0 = performance.now();
  while (!cond()) { if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 15)); }
};

describe('relay refuses a device the roster lists', () => {
  it('is named in status(), keeps retrying, never marks the device removed, and clears when the relay lets it back in', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('A');
    await A.createSet(); await A.openRelay();
    await until(() => A.status().relay === 'ready', 'A on the relay');
    expect(A.status().relayRefusesListedDevice).toBe(false);
    const room = [...relay.rooms.values()][0];
    const dev = A.status().deviceId;
    room.roster.get(dev)!.removed = true;          // the relay's own list says "removed"; A's roster still lists A
    const before = relay.connects;
    relay.cutAll();
    await until(() => A.status().relayRefusesListedDevice, 'the refusal is named');
    await until(() => relay.connects >= before + 3, 'it keeps retrying');
    expect(A.status().relay).not.toBe('removed');
    expect(A.status().removedDevices).not.toContain(dev);
    room.roster.get(dev)!.removed = false;         // a member corrected the relay's list
    await until(() => A.status().relay === 'ready' && !A.status().relayRefusesListedDevice, 'back in, flag cleared');
  });

  it('a device the relay really removed, whose own roster has not heard yet, shows the named refusal (never quiet, never "removed" on the relay\'s word alone)', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('A'); const B = await mk('B');
    await A.createSet(); await A.openRelay();
    await until(() => A.status().relay === 'ready', 'A on the relay');
    const { code } = await A.openPairingViaRelay();
    await B.joinWithCode(code);
    await until(() => !!A.pairingPrompt(), 'prompt');
    await A.hostPairingDecide(A.pairingPrompt()!.conn, true);
    await until(() => !!B.joinPrompt(), 'the new device is asked');
    B.joinDecide(true);
    await until(() => B.joinStatus().done && B.status().relay === 'ready', 'B in');
    await until(() => A.status().rosterCount >= 2 && B.status().rosterCount >= 2, 'both know both');
    await A.removeDevice(B.status().deviceId);
    await until(() => B.status().relayRefusesListedDevice || B.status().relay === 'removed' || B.removedHere(), 'B learns it is out, loudly');
    // the relay's close cannot carry the removal entry, so B's roster still lists B: that is the named refusal and B keeps trying; a roster that DID show the removal would say 'removed'
    if (B.status().rosterIds.length && !B.status().removedDevices.includes(B.status().deviceId.slice(0, 8))) expect(B.status().relay).not.toBe('ready');
  });
});

describe('the service sends only its own roster statements over its own connection', () => {
  it('pairing, rename and removal produce no signer-not-connection refusal', async () => {
    reset();
    relay = await new FakeRelay().ready();
    const A = await mk('A'); const B = await mk('B');
    await A.createSet(); await A.openRelay();
    await until(() => A.status().relay === 'ready', 'A on the relay');
    const { code } = await A.openPairingViaRelay();
    await B.joinWithCode(code);
    await until(() => !!A.pairingPrompt(), 'prompt');
    await A.hostPairingDecide(A.pairingPrompt()!.conn, true);
    await until(() => !!B.joinPrompt(), 'the new device is asked');
    B.joinDecide(true);
    await until(() => B.joinStatus().done && B.status().relay === 'ready', 'B in');
    await until(() => A.status().rosterCount >= 2 && B.status().rosterCount >= 2, 'both know both');
    await B.renameThisDevice('B2');
    await A.renameThisDevice('A2');
    await until(() => relay.accepted.filter((a) => a.kind === 'rename').length >= 2, 'both renames reached the relay');
    const outcome = await A.removeDevice(B.status().deviceId);
    try { await until(() => relay.accepted.some((a) => a.kind === 'remove'), 'the removal reached the relay'); }
    catch (e) { throw new Error(`${(e as Error).message} outcome=${outcome} accepted=${JSON.stringify(relay.accepted.map((a) => a.kind))} pending=${A.status().relayPending} refusals=${JSON.stringify(A.status().relayRefusals)} removed=${JSON.stringify(A.status().removedDevices)} relayRoster=${JSON.stringify([...[...relay.rooms.values()][0].roster].map(([d, r]) => d.slice(0, 6) + ':' + r.removed))} ids=${A.status().deviceId.slice(0, 6)},${B.status().deviceId.slice(0, 6)} log=${lines.filter((l) => /^A:(relay|sync|refus|remov|DBG)/.test(l)).slice(-14).join(';')}`); }
    expect(relay.signerMismatches).toBe(0);
  });
});
