import { readUsed, writeUsed } from '../../src/main/automations/mesh-history';
// What the automations engine asks of the Mesh (mesh/automations-port.ts), between two real services (in-memory relay, virtual clock).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceWorld } from './service-world';
import fs from 'node:fs';
import path from 'node:path';
import { appAutomationMesh } from '../../src/main/mesh/automations-port';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const port = (n: string) => W.devs[n].svc.automations;
const id = (n: string): string => W.devs[n].svc.status().deviceId;
const get = async (n: string, job: string) => (await port(n).records()).list.find((r) => r.id === job)?.fields;
/** Let a call that waits on the world's own clock finish. */
async function during<T>(p: Promise<T>, what: string): Promise<T> {
  let done = false; let out: T | undefined; let failed: unknown;
  void p.then((v) => { out = v; done = true; }, (e) => { failed = e ?? new Error(what); done = true; });
  await W.until(() => done, what, 60_000, 500);
  if (failed) throw failed;
  return out as T;
}

async function two(): Promise<void> {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => W.devs.A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both know both', 60_000);
}

describe('who is on', () => {
  it('lists both devices and the other as on; a device alone has no one to agree with', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A'); await A.svc.createSet();
    expect(await port('A').peers()).toBeNull();
    await W.stopAll();
    await two();
    const p = (await during(port('A').peers(), 'peers'))!;
    expect(p.self).toBe(id('A'));
    expect(p.devices.map((d) => [d.name, d.phone]).sort()).toEqual([['A', false], ['B', false]]);
    expect(p.online).toEqual([id('B')]);
    expect(p.superHost).toBeNull();
    expect(p.cloudCaching).toBe(true);
    expect(typeof p.link).toBe('number');
  }, 180_000);

  it('gives a new connection number after a drop, and none while there is none', async () => {
    await two();
    const before = (await during(port('A').peers(), 'peers'))!.link;
    W.devs.A.carrier.setOnline(false);
    const cut = (await during(port('A').peers(), 'peers cut off'))!;
    expect([cut.link, cut.online]).toEqual([null, []]);
    expect((await during(port('A').records(), 'records cut off')).caughtUp).toBe(false);
    W.devs.A.carrier.setOnline(true);
    const after = (await during(port('A').peers(), 'peers back'))!.link;
    expect(typeof after).toBe('number'); expect(after).not.toBe(before);
  }, 180_000);
});

describe('switched on but not running (starting, or it failed to start)', () => {
  const down = (n: string) => appAutomationMesh(() => null, Promise.resolve({ userData: W.devs[n].dir, packaged: false }));
  const switchOn = (n: string, enabled: boolean): void => fs.writeFileSync(path.join(W.devs[n].dir, 'mesh-switch.json'), JSON.stringify({ enabled }));

  it('a device that is in a set says so, with nobody on and no connection, so nothing is claimed', async () => {
    await two(); switchOn('A', true);
    await during(port('A').peers(), 'peers');
    expect(await down('A').peers()).toEqual({ self: '', devices: [], superHost: null, online: [], cloudCaching: true, link: null });
    switchOn('A', false);
    expect(await down('A').peers()).toBeNull();
  }, 180_000);

  it('waits for the app to start the Mesh before it answers', async () => {
    await two(); switchOn('A', true);
    await during(port('A').peers(), 'peers');
    let start!: (at: { userData: string }) => void; let answer: unknown = 'none yet';
    const early = appAutomationMesh(() => null, new Promise((r) => { start = r; }));
    const asked = early.peers().then((p) => { answer = p; });
    await W.elapse(5_000, 1_000);
    expect(answer).toBe('none yet');
    start({ userData: W.devs.A.dir });
    await during(asked, 'answered');
    expect(answer).toMatchObject({ link: null, online: [] });
  }, 180_000);

  it('a device that is in no set with others is left to run its own', async () => {
    W = serviceWorld(['A']); const A = await W.boot('A'); await A.svc.createSet(); switchOn('A', true);
    await port('A').peers();
    expect(await down('A').peers()).toBeNull();
  }, 180_000);
});

describe('the claim in the synced record', () => {
  /** An automation both devices have: what is kept beside its record is only read with it. */
  const made = async (job = 'job_1'): Promise<void> => {
    await two();
    await during(port('A').write(job, { def: '{"a":1}' }), 'made');
    await W.until(async () => (await get('B', job))?.def !== undefined, 'B has it', 60_000);
  };
  it('is stored by the relay before write answers, and reaches the other device even if the writer then sleeps', async () => {
    await two();
    expect(await during(port('A').write('job_1', { def: '{"a":1}', on: true }), 'write')).toBe(true);
    expect(await during(port('A').write('job_1', { claimed: '1000', claimedBy: id('A') }), 'claim')).toBe(true);
    await W.stop('A');
    await W.until(async () => (await get('B', 'job_1'))?.claimed === '1000', 'B reads the claim', 60_000);
    expect(await get('B', 'job_1')).toEqual({ def: '{"a":1}', on: true, claimed: '1000', claimedBy: id('A') });
    expect((await during(port('B').records(), 'records')).caughtUp).toBe(true);
  }, 180_000);

  it('each device\'s own runs reach the other, and only its own can be taken back', async () => {
    await made();
    const line = (n: string, at: number) => ({ id: `r${n}`, at, by: id(n), outcome: 'done' });
    const listed = async (n: string): Promise<string[]> => (JSON.parse(String((await get(n, 'job_1'))?.runs ?? '[]')) as { id: string }[]).map((l) => l.id);
    expect(await during(port('A').write('job_1', { runs: JSON.stringify([line('A', 1000)]) }), 'runs')).toBe(true);
    await during(port('B').write('job_1', { runs: JSON.stringify([line('B', 2000), line('A', 3000)]) }), 'its own');
    await W.until(async () => (await listed('A')).length === 2, 'A lists both', 60_000);
    expect([await listed('A'), await listed('B')]).toEqual([['rB', 'rA'], ['rB', 'rA']]);
    await during(port('B').write('job_1', { runs: '[]' }), 'emptied');
    await W.until(async () => (await listed('A')).length === 1, 'only its own went', 60_000);
  }, 180_000);

  it('only rises, whatever order or clock the writers had', async () => {
    await made();
    await during(port('A').write('job_1', { claimed: '5000', claimedBy: id('A') }), 'claim');
    await W.until(async () => (await get('B', 'job_1'))?.claimed === '5000', 'B has it', 60_000);
    await W.elapse(60_000, 5_000);
    await during(port('B').write('job_1', { claimed: '4000' }), 'an older one, written later');
    await W.elapse(30_000, 5_000);
    expect([(await get('A', 'job_1'))!.claimed, (await get('B', 'job_1'))!.claimed]).toEqual(['5000', '5000']);
  }, 180_000);

  it('a claim from a clock far ahead is passed over, so later claims still count', async () => {
    await made();
    const now = (): number => W.clock.now();
    const year = String(now() + 365 * 24 * 3600_000); const good = String(now());
    await during(port('A').write('job_1', { claimed: good, claimedBy: id('A') }), 'claim');
    await W.until(async () => (await get('B', 'job_1'))?.claimed === good, 'B has it', 60_000);
    await during(port('B').write('job_1', { claimed: year, claimedBy: id('B') }), 'far ahead');
    await W.elapse(30_000, 5_000);
    expect([(await get('A', 'job_1'))!.claimed, (await get('B', 'job_1'))!.claimed]).toEqual([good, good]);
    const next = String(now());
    expect(await during(port('A').write('job_1', { claimed: next, claimedBy: id('A') }), 'a later one')).toBe(true);
    await W.until(async () => (await get('B', 'job_1'))?.claimed === next, 'B reads the later claim', 60_000);
    expect((await get('A', 'job_1'))!.claimed).toBe(next);
  }, 180_000);

  it('a device cut off from the relay is told its claim was not stored, and it is on its own disk', async () => {
    await made();
    W.devs.B.carrier.setOnline(false);
    expect(await during(port('B').write('job_1', { claimed: '1000', claimedBy: id('B') }), 'write cut off')).toBe(false);
    expect((await get('B', 'job_1'))!.claimed).toBe('1000');
  }, 180_000);

  it('a claim made while the clock was a year ahead does not stop later claims from being recorded', async () => {
    await two();
    const far = W.clock.now() + 365 * 86_400_000;
    await during(port('A').write('j1', { def: 'x', claimed: String(far), claimedBy: id('A') }), 'w1');
    const real = W.clock.now();
    const stored = await during(port('A').write('j1', { claimed: String(real), claimedBy: id('A') }), 'w2');
    await W.elapse(60_000, 1_000);
    expect(stored).toBe(true);
    expect((await get('B', 'j1'))?.claimed).toBe(String(real));
  }, 180_000);

  it('a removal stays, and a field nobody defined is not taken', async () => {
    await two();
    await during(port('A').write('job_1', { deleted: true, cannot: '' }), 'remove');
    await during(port('A').write('job_1', { deleted: false }), 'undo');
    expect((await get('A', 'job_1'))!.deleted).toBe(true);
    expect(await during(port('A').write('job_1', { nonsense: 'x' }), 'unknown field')).toBe(false);
  }, 180_000);
});

describe('the question', () => {
  it('is answered by the other device with yes or a reason', async () => {
    await two();
    const asked: Array<[string, string]> = [];
    port('B').answerWith(async (from, body) => { asked.push([from, body]); return body === 'ok?' ? { ok: true } : { ok: false, reason: 'taken' }; });
    expect(await during(port('A').ask(id('B'), 'ok?'), 'yes')).toEqual({ ok: true });
    expect(await during(port('A').ask(id('B'), 'again?'), 'no')).toEqual({ ok: false, reason: 'taken' });
    expect(asked).toEqual([[id('A'), 'ok?'], [id('A'), 'again?']]);
  }, 180_000);

  it('gets no answer from a device that is off, and survives one lost answer', async () => {
    await two();
    let answers = 0;
    port('B').answerWith(async () => { answers++; return { ok: true }; });
    const link = (W.devs.B.svc as unknown as { link: { sendLive(a: { kind: string }): boolean } }).link;
    const send = link.sendLive.bind(link); let drop = 1;
    vi.spyOn(link, 'sendLive').mockImplementation((a) => (a.kind === 'auto.answer' && drop-- > 0 ? true : send(a)));
    expect(await during(port('A').ask(id('B'), 'q'), 'asked again')).toEqual({ ok: true });
    expect(answers).toBe(1); // asked twice, acted on once
    W.devs.B.carrier.setOnline(false);
    expect(await during(port('A').ask(id('B'), 'q'), 'nobody there')).toBeNull();
  }, 180_000);
  it('one request that is slow to finish is acted on once', async () => {
    await two();
    let calls = 0;
    port('B').answerWith(async () => { calls++; await new Promise<void>((r) => W.clock.setTimeout(() => r(), 5_000)); return { ok: true }; });
    const a = await during(port('A').ask(id('B'), '{"t":"control"}'), 'ask');
    await W.elapse(20_000, 500);
    expect(a).toEqual({ ok: true });
    expect(calls).toBe(1);
  }, 180_000);

  const held = (n: string, job: string): string[] => W.devs[n].svc.allNewest(`rec:automation:${job}`).map((v) => v.writer);

  it('a deleted automation keeps no newest-only values: each device empties its own, and the deletion stays', async () => {
    await two();
    await during(port('A').write('d1', { def: '{"a":1}' }), 'made');
    await during(port('A').write('d1', { claimed: '5', claimedBy: id('A') }), 'a claims');
    await during(port('B').write('d1', { runs: JSON.stringify([{ id: 'r', at: 1, by: id('B'), outcome: 'ok' }]) }), 'b ran');
    await W.until(() => held('A', 'd1').length === 2 && held('B', 'd1').length === 2, 'both hold both', 60_000);
    await during(port('A').write('d1', { deleted: true }), 'deleted');
    await W.until(async () => (await get('B', 'd1'))?.deleted === true, 'B hears', 60_000);
    await port('A').forget('d1'); await port('B').forget('d1');
    await W.until(() => held('A', 'd1').length === 0 && held('B', 'd1').length === 0, 'emptied on both', 60_000);
    expect((await get('A', 'd1'))?.deleted).toBe(true);
  }, 180_000);

  it('values from a set that was left are gone at the next start', async () => {
    await two();
    await during(port('A').write('s1', { def: '{"a":1}' }), 'made');
    await during(port('A').write('s1', { claimed: '5', claimedBy: id('A') }), 'a claims');
    await W.until(() => held('B', 's1').length === 1, 'B holds it', 60_000);
    void W.devs.A.svc.removeDevice(id('B'));
    await W.until(() => W.devs.B.svc.deviceOwner.removedHere(), 'B knows', 200_000, 500);
    expect(held('B', 's1').length).toBe(1); // removed is not left: nothing is thrown away yet
    await during(W.devs.B.svc.deviceOwner.forgetRemovedSet(), 'B leaves');
    await during(W.devs.B.svc.createSet(), 'a new set');
    await W.until(() => !!W.devs.B.svc.chatOwner.records, 'started', 60_000);
    expect(held('B', 's1')).toEqual([]);
  }, 240_000);

  it("keeps what an offline device has used when another writes without having heard it", async () => {
    await two();
    await during(port('A').write('u1', { def: '{"a":1}' }), 'made');
    await W.until(async () => (await get('B', 'u1')) !== undefined, 'B has it', 60_000);
    const used = (n: string, dollars: number): string => writeUsed({ [id(n)]: { day: new Date(W.clock.now()).toISOString().slice(0, 10), runsToday: 1, dollars, tokens: 0 } });
    W.devs.B.carrier.setOnline(false);
    await during(port('A').write('u1', { used: used('A', 8) }), 'a');
    await during(port('B').write('u1', { used: used('B', 1) }), 'b, not having heard it');
    W.devs.B.carrier.setOnline(true);
    const both = async (n: string): Promise<boolean> => Object.keys(readUsed((await get(n, 'u1'))?.used, W.clock.now())).length === 2;
    await W.until(async () => (await both('A')) && (await both('B')), 'both figures on both', 120_000);
  }, 180_000);
});
