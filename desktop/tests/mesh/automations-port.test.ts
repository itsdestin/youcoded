// What the automations engine asks of the Mesh (mesh/automations-port.ts), between two real services (in-memory relay, virtual clock).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceWorld } from './service-world';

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

describe('the claim in the synced record', () => {
  it('is stored by the relay before write answers, and reaches the other device even if the writer then sleeps', async () => {
    await two();
    expect(await during(port('A').write('job_1', { def: '{"a":1}', on: true }), 'write')).toBe(true);
    expect(await during(port('A').write('job_1', { claimed: '1000', claimedBy: id('A') }), 'claim')).toBe(true);
    await W.stop('A');
    await W.until(async () => (await get('B', 'job_1'))?.claimed === '1000', 'B reads the claim', 60_000);
    expect(await get('B', 'job_1')).toEqual({ def: '{"a":1}', on: true, claimed: '1000', claimedBy: id('A') });
    expect((await during(port('B').records(), 'records')).caughtUp).toBe(true);
  }, 180_000);

  it('only rises, whatever order or clock the writers had', async () => {
    await two();
    await during(port('A').write('job_1', { claimed: '5000', claimedBy: id('A') }), 'claim');
    await W.until(async () => (await get('B', 'job_1'))?.claimed === '5000', 'B has it', 60_000);
    await W.elapse(60_000, 5_000);
    await during(port('B').write('job_1', { claimed: '4000' }), 'an older one, written later');
    await W.elapse(30_000, 5_000);
    expect([(await get('A', 'job_1'))!.claimed, (await get('B', 'job_1'))!.claimed]).toEqual(['5000', '5000']);
  }, 180_000);

  it('a device cut off from the relay is told its claim was not stored, and it is on its own disk', async () => {
    await two();
    W.devs.B.carrier.setOnline(false);
    expect(await during(port('B').write('job_1', { claimed: '1000', claimedBy: id('B') }), 'write cut off')).toBe(false);
    expect((await get('B', 'job_1'))!.claimed).toBe('1000');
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
    expect(answers).toBe(2);
    W.devs.B.carrier.setOnline(false);
    expect(await during(port('A').ask(id('B'), 'q'), 'nobody there')).toBeNull();
  }, 180_000);
});
