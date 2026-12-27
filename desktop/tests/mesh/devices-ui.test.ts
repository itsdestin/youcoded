// The Devices screens' engine layer (main/mesh/devices-ui.ts) against REAL services and the stand-in relay: the list, adding a device
// (the code, the matching number, the question), joining, cancelling, removing (and the devices a removed device added),
// the 30-day offer, and every named failure. Plus the off switch: nothing runs and nothing is created while the Mesh is off.
import fs from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { DeviceSeen } from '../../src/main/mesh/device-seen';
import { MeshDevicesUi, failureFromJoin, STALE_AFTER_DAYS } from '../../src/main/mesh/devices-ui';
import { activeMeshUi, pushToWindows, setActiveMeshUi, setMeshPushSink } from '../../src/main/mesh/active';
import { startMeshIfEnabled } from '../../src/main/mesh/boot-hook';
import { meshChannels } from '../../src/main/ipc/mesh';
import { newTypedCode } from '../../src/main/mesh/pair-flow';
import { FakeRelay } from './fake-relay';
import { tmp } from './helpers';

const live: Array<{ stop(): Promise<void> }> = [];
let relay: FakeRelay;
afterEach(async () => { while (live.length) await live.pop()!.stop(); await relay?.close(); setActiveMeshUi(null); });
const mk = async (name: string, now?: () => number, uiOpts: { graceMs?: number; longGraceMs?: number } = {}, reuseDir?: string, extra: Partial<ConstructorParameters<typeof MeshService>[0]> = {}) => {
  const dir = reuseDir ?? tmp(`du-${name}-`);
  const svc = new MeshService({ userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: name, platform: 'linux', log: () => undefined, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000, removeWaitMs: 3000, ...(now ? { now } : {}), ...extra });
  await svc.start();
  live.push(svc);
  return { svc, ui: new MeshDevicesUi(svc, { ...(now ? { now } : {}), ...uiOpts }), dir };
};
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 6000): Promise<void> => {
  const t0 = performance.now();
  while (!(await cond())) { if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); }
};
const first = async () => {
  relay = await new FakeRelay().ready();
  const A = await mk('Alpha');
  await A.svc.createSet(); await A.svc.openRelay();
  await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
  return A;
};
/** The person pressing "Add this device": ONE call, naming the pairing and the number the screen showed. */
const yes = async (host: { ui: MeshDevicesUi }) => { const h = (await host.ui.state()).hosting!; return host.ui.addDecide(true, { id: h.id!, number: h.number! }); };
/** The person at the new device: compares the number and says it matches. */
async function confirmOnNew(joiner: { ui: MeshDevicesUi }): Promise<void> {
  await until(async () => ['confirm', 'combine'].includes((await joiner.ui.state()).joining?.stage ?? ''), 'the new device is asked');
  expect(joiner.ui.joinDecide(true, (await joiner.ui.state()).joining!.number)).toEqual({ ok: true });
}
/** Pair `joiner` into `host`'s set through the screens' own calls (the person's tap on Add this device is one call). */
async function pair(host: Awaited<ReturnType<typeof mk>>, joiner: Awaited<ReturnType<typeof mk>>): Promise<void> {
  expect((await host.ui.addOpen()).ok).toBe(true);
  const code = (await host.ui.state()).hosting!.code;
  expect((await joiner.ui.join(code)).ok).toBe(true);
  await until(async () => (await host.ui.state()).hosting?.stage === 'asking', 'the question on the host');
  expect((await yes(host)).ok).toBe(true);
  await confirmOnNew(joiner);
  await until(async () => (await joiner.ui.state()).joining?.stage === 'done', 'the joiner done');
  joiner.ui.joinCancel();
  host.ui.addClose();
}

describe('the list', () => {
  it('a set of one lists this device alone; the other rows say who added them', async () => {
    const A = await first();
    const s = await A.ui.state();
    expect(s.on).toBe(true);
    expect(s.inSet).toBe(true);
    expect(s.devices).toHaveLength(1);
    expect(s.devices![0]).toMatchObject({ name: 'Alpha', isThis: true, addedBy: null, pending: false });
    const B = await mk('Bravo');
    await pair(A, B);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two rows');
    const rows = (await A.ui.state()).devices!;
    expect(rows[0].isThis).toBe(true);
    expect(rows[1]).toMatchObject({ name: 'Bravo', isThis: false, addedBy: 'Alpha' });
  });
  it('a device that never joined this device\'s set is simply not listed; a device not in a set shows no rows', async () => {
    relay = await new FakeRelay().ready();
    const B = await mk('Bravo');
    const s = await B.ui.state();
    expect(s).toMatchObject({ on: true, inSet: false, devices: [] });
  });
});

describe('adding a device', () => {
  it('with the server unreachable, both sides say a reason: adding says offline, joining says it could not connect', async () => {
    const A = await first();
    const code = (await A.ui.addOpen(), (await A.ui.state()).hosting!.code);
    A.ui.addClose();
    const away = { relayUrl: 'ws://127.0.0.1:1' };                           // nothing listens there
    const B = await mk('Bravo', undefined, {}, undefined, away);
    expect(await B.ui.join(code)).toEqual({ ok: false, failure: { reason: 'cannot-reach' } });
    const C = await mk('Charlie', undefined, {}, undefined, away);
    await C.svc.createSet();
    expect(await C.ui.join(code)).toEqual({ ok: false, failure: { reason: 'cannot-reach' } });   // joining one set to another
    expect(await C.ui.addOpen()).toEqual({ ok: false, failure: { reason: 'relay-not-ready' } });
  }, 60_000);
  it('opens a 19-symbol code that expires in about five minutes; closing it ends the invitation', async () => {
    const A = await first();
    expect((await A.ui.addOpen()).ok).toBe(true);
    const h = (await A.ui.state()).hosting!;
    expect(h.stage).toBe('waiting');
    expect(h.code.replace(/-/g, '')).toHaveLength(19);
    expect(h.expiresAtMs - Date.now()).toBeGreaterThan(4 * 60_000);
    A.ui.addClose();
    expect((await A.ui.state()).hosting).toBeNull();
  });
  it('shows the new device\'s name and the matching number on both sides, and refuses a yes for a question that is not the one shown', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    const h = (await A.ui.state()).hosting!;
    await until(async () => !!(await B.ui.state()).joining?.number, 'number on the joiner');
    expect(h.who).toMatchObject({ name: 'Bravo' });
    expect(h.number).toBe((await B.ui.state()).joining!.number);
    expect(h.combine).toBeUndefined();
    // a yes must name the pairing and the number the person saw: none, a wrong number, a wrong pairing are all refused and nothing is decided
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect(await A.ui.addDecide(true, { id: h.id!, number: '00 00' })).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect(await A.ui.addDecide(true, { id: 'some-other-pairing', number: h.number! })).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect((await A.ui.state()).hosting!.stage).toBe('asking'); // nothing was decided
    expect((await A.ui.state()).devices).toHaveLength(1);
  });
  it('adding is ONE call: the yes for the question shown adds the device, and a second yes is nothing to answer', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two rows');
    expect(await A.ui.addDecide(true, { id: 'x', number: '00 00' })).toEqual({ ok: false, failure: { reason: 'error' } }); // no question is pending any more
  });
  it('No on the host: the new device is told it was not added, and nothing joins', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    expect((await A.ui.addDecide(false)).ok).toBe(true);
    expect((await A.ui.state()).hosting!.stage).toBe('declined');
    await until(async () => (await B.ui.state()).joining?.stage === 'failed', 'joiner told');
    expect((await B.ui.state()).joining!.failure).toEqual({ reason: 'declined' });
    expect((await B.ui.state()).inSet).toBe(false);
    expect((await A.ui.state()).devices).toHaveLength(1);
  });
  it('an invitation shows as closed once its time ran out', async () => {
    let t = Date.now();
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', () => t);
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'relay');
    await A.ui.addOpen();
    t += 6 * 60_000;
    expect((await A.ui.state()).hosting!.stage).toBe('closed');
  });
  it('a code that ran out is replaced by opening again: the new code works, the old one is dead', async () => {
    // Destin, devices built-screens deck, R-3, 2026-12-07: the screen renews an expired code by calling addOpen again.
    let t = Date.now();
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', () => t);
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'relay');
    await A.ui.addOpen();
    const oldCode = (await A.ui.state()).hosting!.code;
    t += 6 * 60_000;
    expect((await A.ui.state()).hosting!.stage).toBe('closed');
    expect((await A.ui.addOpen()).ok).toBe(true);
    const h = (await A.ui.state()).hosting!;
    expect(h.stage).toBe('waiting');
    expect(h.code).not.toBe(oldCode);
    expect(h.expiresAtMs - t).toBeGreaterThan(4 * 60_000);
    // the old code reaches no one: a device typing it is refused, and the new code still waits
    const B = await mk('Bravo');
    // the relay no longer knows the old meeting, so the joiner is refused at once (a named failure, never a half-open pairing)
    expect(await B.ui.join(oldCode)).toEqual({ ok: false, failure: { reason: 'error' } });
    expect((await B.ui.state()).joining).toBeNull();
    expect((await A.ui.state()).hosting!.stage).toBe('waiting');
  });
  it('names why it cannot make a code: not in a set, relay not connected', async () => {
    relay = await new FakeRelay().ready();
    const B = await mk('Bravo');
    expect(await B.ui.addOpen()).toEqual({ ok: false, failure: { reason: 'not-in-set' } });
  });
});

describe('joining', () => {
  it('a short or look-alike code is "bad-code" and starts nothing; a code for a meeting nobody opened is a plain error', async () => {
    relay = await new FakeRelay().ready();
    const B = await mk('Bravo');
    expect(await B.ui.join('K7QD4M')).toEqual({ ok: false, failure: { reason: 'bad-code' } });
    expect((await B.ui.state()).joining).toBeNull();
    expect(await B.ui.join(newTypedCode('K7QD4M').display)).toEqual({ ok: false, failure: { reason: 'error' } });
    expect((await B.ui.state()).joining).toBeNull();
  });
  it('a wrong secret ends as a named failure on the joining device and joins nothing', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    const code = (await A.ui.state()).hosting!.code.replace(/-/g, '');
    await B.ui.join(code.slice(0, 13) + (code.endsWith('A') ? 'BBBBBB' : 'AAAAAA'));
    await until(async () => (await B.ui.state()).joining?.stage === 'failed', 'a failure');
    expect(['wrong-code', 'code-closed']).toContain((await B.ui.state()).joining!.failure!.reason);
    expect((await B.ui.state()).inSet).toBe(false);
  });
  it('Cancel while waiting ends the join on this device (no yes was sent)', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => !!(await B.ui.state()).joining?.number, 'number');
    expect(B.ui.joinCancel()).toEqual({ ok: true });
    expect((await B.ui.state()).joining).toBeNull();
    expect((await B.ui.state()).inSet).toBe(false);
  });
  it('two sets joining: the host sees what each side holds BEFORE saying yes, the joiner is asked too, and No on the joiner changes nothing', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await B.svc.createSet(); await B.svc.openRelay();
    const C = await mk('Charlie');
    await pair(B, C); // Bravo's set is two devices
    await until(async () => (await B.ui.state()).devices!.length === 2, 'Bravo has two devices');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    const h = (await A.ui.state()).hosting!;
    expect(h.combine!.together.map((d) => d.name).sort()).toEqual(['Bravo', 'Charlie']);
    await yes(A); // the combine screen's one confirm
    await until(async () => (await B.ui.state()).joining?.stage === 'confirm', 'the joiner is asked');
    const j = (await B.ui.state()).joining!;
    expect(j.combine!.together.map((d) => d.name)).toContain('Alpha');
    expect(j.number).toBe(h.number);
    B.ui.joinDecide(false);
    await until(async () => (await B.ui.state()).joining?.stage === 'failed', 'declined here');
    expect((await B.ui.state()).joining!.failure).toEqual({ reason: 'declined-here' });
    expect((await A.ui.state()).devices).toHaveLength(1);
  });
});

type H = Awaited<ReturnType<typeof mk>>;
/** What the screen does: preview the device, then remove it with the ticked ones (the Remove dialog's button is the one confirm). */
async function rm(h: H, ids: string[]) {
  await h.ui.removePreview(ids[0]);
  return h.ui.remove(ids);
}
const DAY = 24 * 3600_000;

describe('removing', () => {
  it('never removes this device, never an unknown one, nothing that was not previewed; a previewed device is removed with one call and the row goes', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two rows');
    const bId = (await A.ui.state()).devices![1].id;
    const self = A.svc.status().deviceId;
    await A.ui.removePreview(bId);
    expect(await rm(A, [self])).toMatchObject({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect(await rm(A, ['ab'.repeat(16)])).toMatchObject({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect(await A.ui.remove([])).toMatchObject({ ok: false });
    const r = await rm(A, [bId]);
    expect(r.ok).toBe(true);
    expect([...(r as { removed: string[] }).removed, ...(r as { pending: string[] }).pending]).toEqual([bId]);
    expect((await A.ui.state()).devices!.map((d) => d.name)).toEqual(['Alpha']);
  });
  it('the preview lists the devices the removed one added, and ticking none removes only that device', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    const C = await mk('Charlie');
    await pair(B, C); // Bravo adds Charlie
    await until(async () => (await A.ui.state()).devices!.length === 3, 'three rows on Alpha', 10_000);
    const rows = (await A.ui.state()).devices!;
    const b = rows.find((d) => d.name === 'Bravo')!;
    const c = rows.find((d) => d.name === 'Charlie')!;
    expect(c.addedBy).toBe('Bravo');
    const pv = await A.ui.removePreview(b.id);
    expect(pv.ok && pv.preview.added.map((d) => d.name)).toEqual(['Charlie']);
    expect(await A.ui.removePreview(A.svc.status().deviceId)).toMatchObject({ ok: false });
    await A.ui.remove([b.id]); // Charlie NOT ticked
    const left = (await A.ui.state()).devices!.map((d) => d.name).sort();
    expect(left).toContain('Alpha');
    expect(left).toContain('Charlie'); // only what was ticked goes
    expect(left).not.toContain('Bravo');
  });
  it('ticking the added device removes both in one call', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    const C = await mk('Charlie');
    await pair(B, C);
    await until(async () => (await A.ui.state()).devices!.length === 3, 'three rows', 10_000);
    const rows = (await A.ui.state()).devices!;
    const b = rows.find((d) => d.name === 'Bravo')!;
    const c = rows.find((d) => d.name === 'Charlie')!;
    const r = await rm(A, [b.id, c.id]);
    expect(r.ok).toBe(true);
    expect((await A.ui.state()).devices!.map((d) => d.name)).toEqual(['Alpha']);
  });
  it('refuses ids that are not the preview\'s: none previewed, a duplicate, a device the target did not add, a different target', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    const C = await mk('Charlie');
    await pair(A, C);
    await until(async () => (await A.ui.state()).devices!.length === 3, 'three rows', 10_000);
    const rows = (await A.ui.state()).devices!;
    const b = rows.find((d) => d.name === 'Bravo')!.id;
    const c = rows.find((d) => d.name === 'Charlie')!.id;
    expect(await A.ui.remove([b])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' }, removed: [] }); // no preview was made
    expect(await rm(A, [b, b])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' } }); // duplicate
    expect(await rm(A, [b, c])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' } }); // Charlie was not added by Bravo
    await A.ui.removePreview(b);
    expect(await A.ui.remove([c])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' } }); // the preview was for Bravo
    expect((await A.ui.state()).devices).toHaveLength(3); // nothing was removed by any of that
  });
  it('a removal that stops half way says which devices are gone and which are not (and keeps them apart from "saved, not confirmed")', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    const C = await mk('Charlie');
    await pair(B, C);
    await until(async () => (await A.ui.state()).devices!.length === 3, 'three rows', 10_000);
    const rows = (await A.ui.state()).devices!;
    const b = rows.find((d) => d.name === 'Bravo')!.id;
    const c = rows.find((d) => d.name === 'Charlie')!.id;
    const real = A.svc.removeDevice.bind(A.svc);
    A.svc.removeDevice = async (id: string) => { if (id === c) throw new Error('disk full'); return real(id); };
    const r = await rm(A, [b, c]);
    expect(r).toMatchObject({ ok: false, failure: { reason: 'error' }, notRemoved: [c] });
    const f = r as { removed: string[]; pending: string[] };
    expect([...f.removed, ...f.pending]).toEqual([b]);
    expect((await A.ui.state()).devices!.map((d) => d.name).sort()).toEqual(['Alpha', 'Charlie']);
  });
});

describe('the invitation code', () => {
  it('is not sent again once it was used or declined', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    const code = (await A.ui.state()).hosting!.code;
    await B.ui.join(code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    expect((await A.ui.state()).hosting!.code).not.toBe('');
    await A.ui.addDecide(false);
    expect((await A.ui.state()).hosting).toMatchObject({ stage: 'declined', code: '' });
  });
  it('is not sent after it ran out', async () => {
    let t = Date.now();
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', () => t);
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'relay');
    await A.ui.addOpen();
    t += 6 * 60_000;
    expect((await A.ui.state()).hosting).toMatchObject({ stage: 'closed', code: '' });
  });
});

describe('the 30-day offer', () => {
  const away = async (t: () => number, uiOpts = { graceMs: 0 }) => {
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', t, uiOpts);
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'relay');
    const B = await mk('Bravo');
    await pair(A, B);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two rows');
    return { A, B };
  };
  const bGone = async (A: H, B: H) => {
    await B.svc.stop();
    live.splice(live.indexOf(B.svc), 1);
    await until(async () => !(await A.svc.devicesOnline()).length, 'Bravo gone from presence');
  };
  it('a slow answer about who is on does not turn a connected device into one that is off', async () => {
    const t = Date.now();
    const { A, B } = await away(() => t);
    const id = B.svc.status().deviceId!;
    await until(async () => (await A.svc.devicesOnline()).includes(id), 'Bravo on');
    // the answer is stuck behind a slow link for longer than the four seconds it is given
    const slow = vi.spyOn(RelayClient.prototype, 'presence').mockImplementation(() => new Promise<string[]>(() => undefined));
    expect(await A.svc.devicesOnline()).toContain(id);
    slow.mockRestore();
  }, 30_000);
  it('is not made, or acted on, while the answer about who is on is late: a removal is hard to undo', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t);
    await bGone(A, B);
    t += 40 * DAY;
    const s = (await A.ui.state()).stale!;
    expect(s).toBeTruthy();
    const slow = vi.spyOn(RelayClient.prototype, 'presence').mockImplementation(() => new Promise<string[]>(() => undefined));
    expect((await A.ui.state()).stale).toBeNull();
    // refused either way it is worded (the stand-in relay never announces that a device left, so the kept list still holds it here)
    expect(await A.ui.staleAnswer(s.id, true)).toMatchObject({ ok: false });
    expect(A.svc.isMember(s.id)).toBe(true);
    slow.mockRestore();
  }, 60_000);
  it('appears for a device not heard from for 30 days, once; Keep it ends it for good, also after a restart', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t);
    expect((await A.ui.state()).stale).toBeNull();
    await bGone(A, B);
    t += (STALE_AFTER_DAYS + 1) * DAY;
    const s = (await A.ui.state()).stale;
    expect(s).toMatchObject({ name: 'Bravo' });
    expect(s!.days).toBeGreaterThanOrEqual(STALE_AFTER_DAYS);
    expect(await A.ui.staleAnswer(s!.id, false)).toEqual({ ok: true });
    expect((await A.ui.state()).stale).toBeNull();
    // a real restart of the whole service on the same folder: the answer is read from disk
    await A.svc.stop();
    live.splice(live.indexOf(A.svc), 1);
    const A2 = await mk('Alpha', () => t, { graceMs: 0 }, A.dir);
    await until(() => A2.svc.status().relay === 'ready', 'relay again');
    expect((await A2.ui.state()).stale).toBeNull();
    expect(A2.svc.seen.wasOffered(s!.id)).toBe(true);
  });
  it('a device that simply stayed on for 40 days gets no offer (last heard is refreshed from presence, not only on connecting)', async () => {
    let t = Date.now();
    const { A } = await away(() => t);
    await until(async () => (await A.ui.state()).devices!.some((d) => d.online), 'Bravo online');
    t += 40 * DAY;
    expect((await A.ui.state()).stale).toBeNull();
  });
  it('relay not ready (this device offline at launch): no offer, however old; it comes once the relay answers', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t);
    await bGone(A, B);
    t += 40 * DAY;
    A.svc.setOffline(true);
    expect((await A.ui.state()).stale).toBeNull();
    expect(A.svc.presenceOkSince()).toBeNull();
    A.svc.setOffline(false);
    await until(() => A.svc.status().relay === 'ready', 'relay back');
    await until(async () => (await A.ui.state()).stale !== null, 'the offer once the relay answers');
  });
  it('waits a fair while after connecting before judging (10 minutes), and longer after this device itself was off (24 hours)', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t, {} as { graceMs: number });
    await bGone(A, B);
    t += 40 * DAY;
    A.svc.setOffline(true);
    await A.ui.state(); // not connected: the clock on "answering without a break" is cleared
    A.svc.setOffline(false);
    await until(() => A.svc.status().relay === 'ready', 'relay back');
    await until(async () => { await A.svc.devicesOnline(); return A.svc.presenceOkSince() !== null; }, 'presence answers again');
    expect((await A.ui.state()).stale).toBeNull(); // just connected
    t += 11 * 60_000;
    await A.svc.devicesOnline();
    expect((await A.ui.state()).stale).not.toBeNull();
    // restart after this device was off for three days: the long wait applies
    await A.svc.stop();
    live.splice(live.indexOf(A.svc), 1);
    t += 3 * DAY;
    const A2 = await mk('Alpha', () => t, {}, A.dir);
    expect(A2.svc.downtimeSuspect()).toBe(true);
    await until(() => A2.svc.status().relay === 'ready', 'relay again');
    await A2.svc.devicesOnline();
    t += 11 * 60_000;
    expect((await A2.ui.state()).stale).toBeNull();
    t += 25 * 3600_000;
    expect((await A2.ui.state()).stale).not.toBeNull();
  });
  it('a device whose "added" date is far in the past is counted from when THIS device first saw it listed', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t);
    await bGone(A, B);
    await A.svc.stop();
    live.splice(live.indexOf(A.svc), 1);
    // an old file with no "first seen" record, and forty days on: the add entry is 40 days old, but this device has not been watching for that long
    const f = A.dir + '/mesh/devices-seen.json';
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    delete j.first;
    delete j.seen;
    delete j.ownUp;
    fs.writeFileSync(f, JSON.stringify(j));
    t += 40 * DAY;
    const A2 = await mk('Alpha', () => t, { graceMs: 0 }, A.dir);
    await until(() => A2.svc.status().relay === 'ready', 'relay again');
    expect((await A2.ui.state()).stale).toBeNull();
    t += 31 * DAY;
    expect((await A2.ui.state()).stale).not.toBeNull();
  });
  it('is checked again when the person presses Remove: a device that is on now is not removed from an old popup', async () => {
    let t = Date.now();
    const { A, B } = await away(() => t);
    await bGone(A, B);
    t += 40 * DAY;
    const s = (await A.ui.state()).stale!;
    expect(s).toBeTruthy();
    // Bravo comes back on before the person answers
    const B2 = await mk('Bravo', undefined, {}, B.dir);
    await until(async () => (await A.svc.devicesOnline()).includes(s.id), 'Bravo back on');
    expect(await A.ui.staleAnswer(s.id, true)).toEqual({ ok: false, failure: { reason: 'device-is-on' } });
    expect(A.svc.isMember(s.id)).toBe(true);
    void B2;
  });
});

describe('what is remembered about other devices', () => {
  it('a sighting is never later than now, and a future time in a damaged file is pulled back to now', async () => {
    const dir = tmp('seen-');
    let now = 1_000_000;
    const seen = new DeviceSeen(dir, () => now);
    const id = 'ab'.repeat(16);
    seen.note(id, now + 99_000_000);
    expect(seen.get(id)).toBe(now);
    fs.writeFileSync(`${dir}/devices-seen.json`, JSON.stringify({ seen: { [id]: now + 5e9 }, first: { [id]: now + 5e9 }, offered: [] }));
    const again = new DeviceSeen(dir, () => now);
    await again.load();
    expect(again.get(id)).toBe(now);
    expect(again.firstSeen(id)).toBe(now);
    now += 10;
    expect(again.firstSeen(id)).toBe(1_000_000); // remembered, not moved
  });
  it('a damaged file is reported and read as empty, not a crash', async () => {
    const dir = tmp('seen-');
    fs.writeFileSync(`${dir}/devices-seen.json`, '{not json');
    const seen = new DeviceSeen(dir);
    await seen.load();
    expect(seen.get('ab'.repeat(16))).toBeNull();
    expect(seen.wasOffered('ab'.repeat(16))).toBe(false);
  });
  it('a failed save does not stop later ones: the next save writes everything', async () => {
    const parent = tmp('seen-');
    const dir = parent;
    fs.mkdirSync(`${dir}/devices-seen.json`); // a folder where the file belongs: the first write fails
    const seen = new DeviceSeen(dir);
    const id = 'cd'.repeat(16);
    seen.note(id);
    await expect(seen.flush()).rejects.toThrow();
    fs.rmdirSync(`${dir}/devices-seen.json`);
    await seen.flush();
    expect(JSON.parse(fs.readFileSync(`${dir}/devices-seen.json`, 'utf8')).seen[id]).toBeTypeOf('number');
  });
  it('only members are kept: ids that are not on the roster are pruned, and cannot be marked offered through the screen layer', async () => {
    const dir = tmp('seen-');
    const seen = new DeviceSeen(dir);
    const a = 'aa'.repeat(16);
    const b = 'bb'.repeat(16);
    seen.note(a); seen.note(b); await seen.markOffered(b);
    seen.prune(new Set([a]));
    expect(seen.get(a)).not.toBeNull();
    expect(seen.get(b)).toBeNull();
    expect(seen.wasOffered(b)).toBe(false);
    const A = await first();
    expect(await A.ui.staleAnswer('ee'.repeat(16), false)).toEqual({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect(A.svc.seen.wasOffered('ee'.repeat(16))).toBe(false);
  });
});

describe('failure words', () => {
  it('every word the engine reports while joining maps to a named reason, and an unknown word is a plain error (no guessed cause)', () => {
    const cases: Array<[string, string]> = [
      ['declined-here', 'declined-here'], ['declined', 'declined'], ['rejected', 'wrong-code'], ['closed', 'code-closed'], ['busy', 'busy'],
      ['meeting-ended', 'meeting-ended'], ['refused:too-many-devices', 'too-many-devices'], ['refused:same-set', 'same-set'],
      ['join-refused:removed-device', 'removed-device'], ['pairing-error', 'error'], ['merge-error', 'error'], ['whatever', 'error'],
    ];
    for (const [word, reason] of cases) expect(failureFromJoin(word).reason, word).toBe(reason);
  });
});

describe('one tap each: no device unlock anywhere', () => {
  it('a lone device is asked to confirm the number too: the host\'s yes alone adds nothing', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    expect((await B.ui.join((await A.ui.state()).hosting!.code)).ok).toBe(true);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'the question');
    expect((await yes(A)).ok).toBe(true);
    await until(async () => (await B.ui.state()).joining?.stage === 'confirm', 'the new device is asked');
    expect((await A.ui.state()).devices).toHaveLength(1);
    await confirmOnNew(B);
    await until(async () => (await B.ui.state()).joining?.stage === 'done', 'the joiner done');
  });
  it('a join-yes with no question pending is refused and the engine is not told', async () => {
    const A = await first();
    expect(A.ui.joinDecide(true, '12 34')).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(A.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'error' } });
  });
  it('joining with companions: ONE decide call, for the number shown; a different number is question-changed and changes nothing', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await B.svc.createSet(); await B.svc.openRelay();
    const C = await mk('Charlie');
    await pair(B, C);
    await until(async () => (await B.ui.state()).devices!.length === 2, 'Bravo has two devices');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    await yes(A);
    await until(async () => (await B.ui.state()).joining?.stage === 'confirm', 'the joiner is asked');
    const shown = (await B.ui.state()).joining!.number!;
    expect(B.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect(B.ui.joinDecide(true, '00 00')).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect((await B.ui.state()).joining!.stage).toBe('confirm'); // nothing was decided
    expect(B.ui.joinDecide(true, shown).ok).toBe(true); // the one confirm
    await until(async () => (await B.ui.state()).joining?.stage === 'done', 'the joiner is done', 10_000);
  });
  it('removing is a preview and ONE call; the 30-day offer is ONE call', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two rows');
    const b = (await A.ui.state()).devices!.find((d) => !d.isThis)!.id;
    await A.ui.removePreview(b);
    expect((await A.ui.remove([b])).ok).toBe(true);
    expect((await A.ui.state()).devices!.map((d) => d.name)).toEqual(['Alpha']);
  });
  it('a removal is one attempt per preview: the preview is spent whether it worked or not', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await pair(A, B);
    const b = (await A.ui.state()).devices!.find((d) => !d.isThis)!.id;
    await A.ui.removePreview(b);
    expect(await A.ui.remove([b, b])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' } });
    expect(await A.ui.remove([b])).toMatchObject({ ok: false, failure: { reason: 'not-in-preview' } }); // needs a new preview
  });
  it('the channels: no unlock channel exists; a yes sent without the question\'s id and number is refused; every channel refuses a visiting browser', async () => {
    const A = await first();
    setActiveMeshUi(A.ui);
    const call = async (name: string, payload?: unknown) => meshChannels.find((c) => c.name === name)!.handler(payload as never, {} as never);
    expect(meshChannels.find((c) => c.name === 'mesh:unlock')).toBeUndefined();
    expect(await call('mesh:add-decide', { approve: true })).toEqual({ ok: false, failure: { reason: 'error' } }); // nothing asking
    const B = await mk('Bravo');
    await A.ui.addOpen();
    await B.ui.join((await A.ui.state()).hosting!.code);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'asking');
    expect(await call('mesh:add-decide', { approve: true })).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect(await call('mesh:add-decide', { approve: true, unlocked: true, confirmed: true })).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    const h = (await A.ui.state()).hosting!;
    expect(await call('mesh:add-decide', { approve: true, id: h.id, number: h.number })).toEqual({ ok: true });
    for (const c of meshChannels) expect(c.remoteAllowed, c.name).toBe(false);
  });
});

describe('the notice channels', () => {
  it('the first Devices call from a window teaches main where to push, and the push carries no payload; a phone call (no windows) teaches nothing', async () => {
    const A = await first();
    setActiveMeshUi(A.ui);
    const sent: Array<[string, unknown]> = [];
    const state = meshChannels.find((c) => c.name === 'mesh:state')!;
    await state.handler(undefined as never, {} as never);
    pushToWindows('mesh:notices-changed');
    expect(sent).toEqual([]);
    await state.handler(undefined as never, { desktop: { sendToWindows: (c: string, p: unknown) => { sent.push([c, p]); } } } as never);
    pushToWindows('mesh:notices-changed');
    expect(sent).toEqual([['mesh:notices-changed', null]]);
    setMeshPushSink(undefined);
    expect(await meshChannels.find((c) => c.name === 'mesh:notices')!.handler(undefined as never, {} as never)).toEqual([]);
  });
});

describe('the Mesh switch is off', () => {
  it('every Devices call answers "off" having done nothing; no mesh folder, no holder set', async () => {
    const userData = tmp('off-');
    const handle = await startMeshIfEnabled({ userData, safeStorage: { isEncryptionAvailable: () => true, encryptString: (v: string) => Buffer.from(v), decryptString: (b: Buffer) => b.toString() }, packaged: true });
    expect(handle).toBeNull();
    expect(activeMeshUi()).toBeNull();
    expect(fs.readdirSync(userData)).toEqual([]);
    const call = async (name: string, payload?: unknown) => meshChannels.find((c) => c.name === name)!.handler(payload as never, {} as never);
    expect(await call('mesh:state')).toEqual({ on: false });
    for (const [name, payload] of [['mesh:add-open'], ['mesh:add-close'], ['mesh:add-decide', { approve: true }], ['mesh:join', { code: 'X' }], ['mesh:join-decide', { approve: true }], ['mesh:join-cancel'], ['mesh:remove-preview', { device: 'a' }], ['mesh:stale-answer', { device: 'a', remove: true }]] as Array<[string, unknown?]>) {
      expect(await call(name, payload), name).toEqual({ ok: false, failure: { reason: 'off' } });
    }
    expect(await call('mesh:remove', { devices: ['a'] })).toEqual({ ok: false, failure: { reason: 'off' }, removed: [], pending: [], notRemoved: [] });
    expect(await call('mesh:notices')).toEqual([]);
    expect(await call('mesh:notices-ack', { keys: ['a'] })).toEqual({ ok: false, failure: { reason: 'off' } });
    expect(() => pushToWindows('mesh:notices-changed')).not.toThrow(); // no window has asked: nothing to push to, nothing happens
    expect(fs.readdirSync(userData)).toEqual([]);
  });
  it('every Devices channel refuses a visiting browser (remoteAllowed:false) and is in the table', async () => {
    // the copy channels are window-only too, and answer "off" with the switch off
    for (const n of ['mesh:fetch-project-facts', 'mesh:fetch-project', 'mesh:fetch-project-cancel']) expect(meshChannels.find((c) => c.name === n)?.remoteAllowed).toBe(false);
    // Devices screens, the Resume list's chats and open-chat, ONE continue-here (for the Resume popup and the chat strip), upload-attachment, the two move calls (facts, move) and watch-call (the window's door to a watched chat's own device)
    // (+3: the copy-this-chat's-project facts, start and cancel; +1: the copies in progress, asked once by a window opened later)
    // (+2: the list of projects whose sync needs a person, and set-up-again for one)
    // (+1: the window tells the engine a chat switched to using its project, for one log line)
    // (+1: restore chats from GitHub into this device's Mesh, one time)
    // (+1: restore from the chosen backup provider: GitHub, Drive or iCloud)
    // (+3: removed files list, restore, restore all)
    // (+4: battery exemption status, request and the ask-once memory get and set)
    // (+3: super-host phase 2: rename this device, make it the super-host, stop being it)
    // (+1: the unsent messages of a watched chat)
    expect(meshChannels.find((c) => c.name === 'mesh:resume-second-version')?.remoteAllowed).toBe(false);
    expect(meshChannels.find((c) => c.name === 'mesh:unsent')?.remoteAllowed).toBe(false);
    expect(meshChannels.find((c) => c.name === 'mesh:delete-second-version')?.remoteAllowed).toBe(false);
    expect(meshChannels.length).toBe(60);   // +1: rename the files Windows cannot save; +1: call off an open; +1: cancel a move; (+1: the projects on other devices) // (+2: a new chat on another device: its choices, and start) // (+1: resume a second version) // +1: delete one // +2: the cloud caching and keep-old-chats switches; +3: a project's files that are not here (list, get, stop)
    for (const n of ['mesh:rename-device', 'mesh:make-super-host', 'mesh:remove-super-host']) expect(meshChannels.find((c) => c.name === n)?.remoteAllowed, n).toBe(false);
    // (+1: back up now, the real push-only GitHub backup, once, right away)
    expect(meshChannels.find((c) => c.name === 'mesh:backup-now')?.remoteAllowed).toBe(false);
    expect(meshChannels.find((c) => c.name === 'mesh:restore-from-github')?.remoteAllowed).toBe(false);
    expect(meshChannels.find((c) => c.name === 'mesh:restore-from-backup')?.remoteAllowed).toBe(false);
    // the provider-neutral restore: Drive and iCloud say "not available" by name (no restore exists for them yet); an unknown provider says the same; GitHub goes to the real restore (off here: no running Mesh)
    const restore = async (provider: unknown) => meshChannels.find((c) => c.name === 'mesh:restore-from-backup')!.handler({ provider } as never, {} as never);
    for (const p of ['drive', 'icloud', 'dropbox', undefined]) expect(await restore(p), String(p)).toEqual({ ok: false, failure: { reason: 'not-available' } });
    expect(await restore('github')).toMatchObject({ ok: false });
    expect(await restore('github')).not.toEqual({ ok: false, failure: { reason: 'not-available' } });
    for (const c of meshChannels) { expect(c.remoteAllowed, c.name).toBe(false); expect(c.name.startsWith('mesh:')).toBe(true); }
  });
});

describe('the super-host on the list (phase 2)', () => {
  it('a computer can be offered the role, the holder is marked on every device, and the three calls answer by name', async () => {
    // WHY the chat store on: a device without it is refused the role by name (tests/mesh/superhost-one-holder.test.ts)
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', undefined, {}, undefined, { replicator: true });
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    const B = await mk('Bravo', undefined, {}, undefined, { replicator: true });
    await pair(A, B);
    await until(async () => (await B.ui.state()).devices?.length === 2, 'Bravo lists both');
    const rowOf = async (who: typeof A, name: string) => (await who.ui.state()).devices!.find((d) => d.name === name)!;
    expect(await rowOf(A, 'Alpha')).toMatchObject({ isThis: true, canBeSuperHost: true, superHost: false });
    expect((await rowOf(A, 'Bravo')).canBeSuperHost).toBeUndefined();   // only This device's row says whether it could hold the role
    expect(await A.ui.stopSuperHost()).toEqual({ ok: false, failure: { reason: 'not-holder' } });
    expect(await A.ui.makeSuperHost()).toEqual({ ok: true });
    await until(async () => (await rowOf(B, 'Alpha')).superHost === true, 'Bravo sees Alpha as the super-host');
    expect(await rowOf(A, 'Alpha')).toMatchObject({ superHost: true });
    expect(await rowOf(B, 'Bravo')).toMatchObject({ superHost: false });
    expect(await B.ui.renameThisDevice('')).toEqual({ ok: false, failure: { reason: 'name-empty' } });
    expect(await B.ui.renameThisDevice('y'.repeat(121))).toEqual({ ok: false, failure: { reason: 'name-too-long' } });
    expect(await B.ui.renameThisDevice('Study PC')).toEqual({ ok: true });
    await until(async () => !!(await A.ui.state()).devices!.find((d) => d.name === 'Study PC'), 'Alpha sees the new name');
  }, 60_000);

  it('the holder that is off shows how long it has been unreachable; the screen draws its warning from that', async () => {
    let skew = 0;
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', undefined, {}, undefined, { replicator: true });
    await A.svc.createSet(); await A.svc.openRelay();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    const B = await mk('Bravo', () => Date.now() + skew, {}, undefined, { replicator: true });
    await pair(A, B);
    await until(async () => (await B.ui.state()).devices?.length === 2, 'Bravo lists both');
    expect(await A.ui.makeSuperHost()).toEqual({ ok: true });
    await until(async () => (await B.ui.state()).devices!.find((d) => d.name === 'Alpha')?.superHost === true, 'Bravo sees Alpha as the super-host');
    await until(async () => (await B.ui.state()).devices!.find((d) => d.name === 'Alpha')?.unreachableMs === null, 'Alpha is on the relay');
    await A.svc.stop();
    await until(async () => typeof (await B.ui.state()).devices!.find((d) => d.name === 'Alpha')?.unreachableMs === 'number', 'Alpha is off');
    skew = 61 * 60_000;
    const gone = (await B.ui.state()).devices!.find((d) => d.name === 'Alpha')!;
    expect(gone.unreachableMs).toBeGreaterThanOrEqual(60 * 60_000);
    expect(gone.superHost).toBe(true);
  }, 60_000);
});

describe('the other device quits in the middle of pairing', () => {
  const asked = async () => {
    const A = await first();
    const B = await mk('Bravo');
    await A.ui.addOpen();
    expect((await B.ui.join((await A.ui.state()).hosting!.code)).ok).toBe(true);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'the question on the host');
    return { A, B };
  };
  it('before the yes: the window says so at once, and a yes is not answered ok', async () => {
    const { A, B } = await asked();
    const h = (await A.ui.state()).hosting!;
    await B.svc.stop();
    await until(async () => (await A.ui.state()).hosting?.stage === 'ended', 'the host hears of it');
    expect(await A.ui.addDecide(true, { id: h.id!, number: h.number! })).toEqual({ ok: false, failure: { reason: 'meeting-ended' } });
  });
  it('after the host said yes, while the other person still has to: the same', async () => {
    const A = await first();
    const B = await mk('Bravo');
    await B.svc.createSet();
    await A.ui.addOpen();
    expect((await B.ui.join((await A.ui.state()).hosting!.code)).ok).toBe(true);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'the question on the host');
    expect((await yes(A)).ok).toBe(true);
    await B.svc.stop();
    await until(async () => (await A.ui.state()).hosting?.stage === 'ended', 'the host hears of it');
  });
  it('the joining side: it says so, and a yes after that is not answered ok', async () => {
    const { A, B } = await asked();
    await yes(A).catch(() => undefined);
    await until(async () => ['confirm', 'combine', 'done'].includes((await B.ui.state()).joining?.stage ?? ''), 'the new device is asked');
    const number = (await B.ui.state()).joining!.number!;
    await A.svc.stop();
    await until(async () => (await B.ui.state()).joining?.stage === 'failed', 'the joiner hears of it');
    expect(B.ui.joinDecide(true, number)).toEqual({ ok: false, failure: { reason: 'meeting-ended' } });
  });
});

describe('"Finishing" when the other device quits', () => {
  it.each([['a device on its own', false], ['two sets joining', true]])('ends by itself (%s)', async (_name, ownSet) => {
    const A = await first();
    const B = await mk('Bravo');
    if (ownSet) await B.svc.createSet();
    await A.ui.addOpen();
    expect((await B.ui.join((await A.ui.state()).hosting!.code)).ok).toBe(true);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'the question on the host');
    await yes(A);
    await confirmOnNew(B);
    await A.svc.stop();
    await until(async () => ['failed', 'done'].includes((await B.ui.state()).joining?.stage ?? ''), 'Finishing ends', 15_000);
  });
});
