// "Prove the person is at this device": the policy (unlock-gate.ts), the Devices layer's use of it (devices-ui.ts), the IPC edge, and each platform's
// reading of what its system said (presence.ts) with the system's programs FAKED. No real system prompt is ever opened by these tests.
import { afterEach, describe, expect, it } from 'vitest';
import { insecureTestSealer } from '../../src/main/mesh/keystore';
import { MeshService } from '../../src/main/mesh/service';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { activeMeshUi, setActiveMeshUi } from '../../src/main/mesh/active';
import { meshChannels } from '../../src/main/ipc/mesh';
import { UnlockGate, UNLOCK_MS } from '../../src/main/mesh/unlock-gate';
import { noLockPresence, systemPresence, windowsOutcome, type Presence, type PresenceResult, type Run, type RunResult } from '../../src/main/mesh/presence';
import { FakeRelay } from './fake-relay';
import { tmp } from './helpers';

/** A presence that answers what it is told and counts how often it was asked (and what it was asked). */
const fakePresence = (answer: PresenceResult | (() => PresenceResult)) => {
  const asked: string[] = [];
  const p: Presence = { confirm: async (reason) => { asked.push(reason); return typeof answer === 'function' ? answer() : answer; } };
  return Object.assign(p, { asked });
};

describe('the gate: what each answer does', () => {
  it('confirmed opens one action', async () => {
    const g = new UnlockGate(fakePresence('confirmed'));
    expect(await g.request('remove:a', 'why', false)).toEqual({ ok: true });
    expect(g.take('remove:a')).toBe(true);
  });
  it('refused: nothing is opened', async () => {
    const g = new UnlockGate(fakePresence('refused'));
    expect(await g.request('add:1', 'why', false)).toEqual({ ok: false, reason: 'unlock-refused' });
    expect(g.take('add:1')).toBe(false);
  });
  it('unavailable is a named refusal, even when the screen claims the app confirmed it', async () => {
    const g = new UnlockGate(fakePresence('unavailable'));
    for (const inApp of [false, true]) {
      expect(await g.request('add:1', 'why', inApp)).toEqual({ ok: false, reason: 'unlock-unavailable' });
      expect(g.take('add:1')).toBe(false);
    }
  });
  it('a presence that throws is unavailable, never a yes', async () => {
    const g = new UnlockGate({ confirm: async () => { throw new Error('boom'); } });
    expect(await g.request('add:1', 'why', true)).toEqual({ ok: false, reason: 'unlock-unavailable' });
  });
  it('no-device-lock: the app\'s own screen comes first; only its Confirm opens the action', async () => {
    const g = new UnlockGate(fakePresence('no-device-lock'));
    expect(await g.request('add:1', 'why', false)).toEqual({ ok: false, reason: 'confirm-in-app' });
    expect(g.take('add:1')).toBe(false);
    expect(await g.request('add:1', 'why', true)).toEqual({ ok: true });
    expect(g.take('add:1')).toBe(true);
  });
  it('a screen\'s "the app confirmed" claim means nothing on a device that has a lock: it is asked the real lock, and a refusal stands', async () => {
    const p = fakePresence('refused');
    const g = new UnlockGate(p);
    expect(await g.request('add:1', 'why', true)).toEqual({ ok: false, reason: 'unlock-refused' });
    expect(p.asked).toHaveLength(1);
  });
  it('the system is asked every time (never remembered), with the reason words', async () => {
    const p = fakePresence('confirmed');
    const g = new UnlockGate(p);
    await g.request('a', 'first words', false); await g.request('b', 'second words', false);
    expect(p.asked).toEqual(['first words', 'second words']);
  });
});

describe('the gate: single use, binding, expiry', () => {
  it('a slip is spent by the first use; a replay is refused', async () => {
    const g = new UnlockGate(fakePresence('confirmed'));
    await g.request('remove:a', 'w', false);
    expect(g.take('remove:a')).toBe(true);
    expect(g.take('remove:a')).toBe(false);
  });
  it('a slip is bound to its target, and a wrong target burns it', async () => {
    const g = new UnlockGate(fakePresence('confirmed'));
    await g.request('remove:a', 'w', false);
    expect(g.take('remove:b')).toBe(false);
    expect(g.take('remove:a')).toBe(false);
  });
  it('a second action needs a second confirmation', async () => {
    const p = fakePresence('confirmed');
    const g = new UnlockGate(p);
    await g.request('add:1', 'w', false);
    expect(g.take('add:1')).toBe(true);
    expect(g.take('add:2')).toBe(false);
    expect(p.asked).toHaveLength(1);
  });
  it('a new ask replaces the old slip, and fresh() tells whether one is usable', async () => {
    const g = new UnlockGate(fakePresence('confirmed'));
    await g.request('a', 'w', false);
    expect(g.fresh()).toBe(true);
    await g.request('b', 'w', false);
    expect(g.take('a')).toBe(false);
    await g.request('b', 'w', false);
    expect(g.take('b')).toBe(true);
    expect(g.fresh()).toBe(false);
  });
  it('a slip expires after 60 seconds, counted from the confirmation (not from when the prompt opened)', async () => {
    let t = 1_000_000;
    const g = new UnlockGate({ confirm: async () => { t += 5 * 60_000; return 'confirmed'; } }, () => t); // the person took five minutes at the prompt
    await g.request('a', 'w', false);
    expect(g.take('a')).toBe(true); // still good: the clock started when it was passed
    await g.request('a', 'w', false);
    t += UNLOCK_MS;
    expect(g.fresh()).toBe(false);
    expect(g.take('a')).toBe(false);
  });
  it('a second prompt while one is open is refused (busy), and the first still finishes', async () => {
    let release!: () => void;
    const g = new UnlockGate({ confirm: () => new Promise<PresenceResult>((r) => { release = () => r('confirmed'); }) });
    const first = g.request('a', 'w', false);
    expect(await g.request('b', 'w', false)).toEqual({ ok: false, reason: 'unlock-busy' });
    release();
    expect(await first).toEqual({ ok: true });
    expect(g.take('a')).toBe(true);
  });
});

// ---- the Devices layer, with real services and the stand-in relay
const joinOk = async (ui: MeshDevicesUi, code: string) => { await ui.unlock({ kind: 'join', code }, true); return ui.join(code); };
const live: Array<{ stop(): Promise<void> }> = [];
let relay: FakeRelay;
afterEach(async () => { while (live.length) await live.pop()!.stop(); await relay?.close(); setActiveMeshUi(null); });
const mk = async (name: string, presence?: Presence) => {
  const svc = new MeshService({ userData: tmp(`pu-${name}-`), sealer: insecureTestSealer({ testMode: true }), testMode: true, relayUrl: relay.url, deviceName: name, platform: 'linux', log: () => undefined, relayBaseDelayMs: 20, genTakeoverMs: 150, headsEveryMs: 1000, removeWaitMs: 3000 });
  await svc.start();
  live.push(svc);
  return { svc, ui: new MeshDevicesUi(svc, presence ? { presence } : {}) };
};
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 6000): Promise<void> => {
  const t0 = Date.now();
  while (!(await cond())) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); }
};
type Dev = Awaited<ReturnType<typeof mk>>;
const numberOf = async (d: Dev) => (await d.ui.state()).hosting!.number!;
/** Alpha (with `presence`) hosts, Bravo joins; leaves Alpha at the "Add this device?" question. */
async function asking(presence: Presence): Promise<{ A: Dev; B: Dev }> {
  relay = await new FakeRelay().ready();
  const A = await mk('Alpha', presence);
  await A.svc.createSet();
  await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
  const B = await mk('Bravo');
  await A.ui.addOpen();
  await joinOk(B.ui, (await A.ui.state()).hosting!.code);
  await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'the question');
  return { A, B };
}

describe('adding and removing through the Devices layer', () => {
  it('add: the OS lock confirms once and the add goes through; the system was asked with the add words', async () => {
    const p = fakePresence('confirmed');
    const { A } = await asking(p);
    expect(await A.ui.unlock({ kind: 'add', number: await numberOf(A) })).toEqual({ ok: true });
    expect(p.asked).toEqual(['Confirm it is you to add a device to YouCoded.']);
    expect((await A.ui.addDecide(true)).ok).toBe(true);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two devices');
  });
  it('add: no confirmation, no add (the question stays); a refused prompt changes nothing; unavailable is named', async () => {
    let answer: PresenceResult = 'refused';
    const { A } = await asking({ confirm: async () => answer });
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    expect(await A.ui.unlock({ kind: 'add', number: await numberOf(A) })).toEqual({ ok: false, failure: { reason: 'unlock-refused' } });
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    answer = 'unavailable';
    expect(await A.ui.unlock({ kind: 'add', number: await numberOf(A) }, true)).toEqual({ ok: false, failure: { reason: 'unlock-unavailable' } });
    expect((await A.ui.state()).hosting!.stage).toBe('asking');
    expect((await A.ui.state()).devices).toHaveLength(1);
  });
  it('add: a device with no lock gets the app screen first; the screen\'s own Confirm then opens it', async () => {
    const { A } = await asking(fakePresence('no-device-lock'));
    expect(await A.ui.unlock({ kind: 'add', number: await numberOf(A) })).toEqual({ ok: false, failure: { reason: 'confirm-in-app' } });
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    expect(await A.ui.unlock({ kind: 'add', number: await numberOf(A) }, true)).toEqual({ ok: true });
    expect((await A.ui.addDecide(true)).ok).toBe(true);
  });
  it('add: a slip for one asking device is not good for another (bound to the engine\'s own question)', async () => {
    const p = fakePresence('confirmed');
    const { A } = await asking(p);
    expect(await A.ui.unlock({ kind: 'remove', devices: ['ab'.repeat(16)] })).toEqual({ ok: true }); // a slip for a REMOVAL
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // is no use for an ADD, and is burned
  });
  it('the question being gone leaves nothing to confirm (an add with nobody asking)', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', fakePresence('confirmed'));
    await A.svc.createSet();
    expect(await A.ui.unlock({ kind: 'add', number: '12 34' })).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(await A.ui.unlock({ kind: 'remove', devices: [] })).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(await A.ui.unlock({ kind: 'combine', number: '12 34' })).toEqual({ ok: false, failure: { reason: 'error' } });
  });
  it('remove: bound to exactly the devices named (order does not matter); a different list, a replay and a refusal all stop', async () => {
    const p = fakePresence('confirmed');
    const { A, B } = await asking(p);
    await A.ui.unlock({ kind: 'add', number: await numberOf(A) });
    await A.ui.addDecide(true);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two devices');
    const bId = (await A.ui.state()).devices!.find((d) => !d.isThis)!.id;
    void B;
    await A.ui.removePreview(bId); // a removal is only taken for the list a preview showed (a merge of the two branches' rules)
    await A.ui.unlock({ kind: 'remove', devices: ['cd'.repeat(16)] });
    expect(await A.ui.remove([bId])).toMatchObject({ ok: false, failure: { reason: 'needs-unlock' }, removed: [] }); // wrong list
    await A.ui.removePreview(bId);
    await A.ui.unlock({ kind: 'remove', devices: [bId] });
    expect((await A.ui.remove([bId])).ok).toBe(true);
    expect(await A.ui.remove([bId])).toMatchObject({ ok: false }); // replay (the device is gone, and the slip is spent)
  });
});

describe('the edge: the screen can only ask', () => {
  const call = async (name: string, payload?: unknown) => meshChannels.find((c) => c.name === name)!.handler(payload as never, {} as never);
  it('a payload that carries a "yes" is ignored; with a lock, only the system can confirm', async () => {
    const p = fakePresence('refused');
    const { A } = await asking(p);
    setActiveMeshUi(A.ui);
    const r = await call('mesh:unlock', { intent: { kind: 'add', number: await numberOf(A) }, inApp: true, confirmed: true, ok: true, fresh: true });
    expect(r).toEqual({ ok: false, failure: { reason: 'unlock-refused' } });
    expect(await call('mesh:add-decide', { approve: true, unlocked: true })).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    expect((await A.ui.state()).unlock!.fresh).toBe(false);
  });
  it('a malformed intent opens nothing and never reaches the system', async () => {
    const p = fakePresence('confirmed');
    const { A } = await asking(p);
    setActiveMeshUi(A.ui);
    for (const bad of [undefined, {}, { intent: 'add' }, { intent: { kind: 'wipe' } }, { intent: { kind: 'remove' } }]) {
      expect(await call('mesh:unlock', bad)).toEqual({ ok: false, failure: { reason: 'off' } });
    }
    expect(p.asked).toHaveLength(0);
  });
  it('with the Mesh off: the unlock channel answers off and no system presence is created or asked', async () => {
    expect(activeMeshUi()).toBeNull();
    expect(await call('mesh:unlock', { intent: { kind: 'add', number: '12 34' }, inApp: true })).toEqual({ ok: false, failure: { reason: 'off' } });
  });
  it('the default (no presence passed) can never open a system prompt: it says "no lock" and so wants the app screen', async () => {
    expect(await noLockPresence.confirm('x')).toBe('no-device-lock');
  });
});

describe('the review findings: joining, spending, and the question seen', () => {
  it('F1: joining needs a confirmation too, tied to the code typed; no confirmation, a wrong code and a replay never reach the engine', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', fakePresence('confirmed'));
    await A.svc.createSet();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    const B = await mk('Bravo', fakePresence('confirmed'));
    await A.ui.addOpen();
    const code = (await A.ui.state()).hosting!.code;
    expect(await B.ui.join(code)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    expect((await B.ui.state()).joining).toBeNull();
    await B.ui.unlock({ kind: 'join', code: 'AAAA-BBBB-CCCC-DDDD-EEE' });
    expect(await B.ui.join(code)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // a slip for another code, burned
    await B.ui.unlock({ kind: 'join', code: code.toLowerCase().replace(/-/g, ' ') }); // spacing and case do not matter
    expect((await B.ui.join(code)).ok).toBe(true);
    B.ui.joinCancel();
    expect(await B.ui.join(code)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // replay
  });
  it('F1: a join-yes with no combine question pending is refused, and with one it needs its own confirmation bound to that question', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', fakePresence('confirmed'));
    await A.svc.createSet();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    expect(A.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'error' } }); // nothing pending
    const B = await mk('Bravo', fakePresence('confirmed'));
    await B.svc.createSet();
    const C = await mk('Charlie', fakePresence('confirmed'));
    await B.ui.addOpen();
    const cc = (await B.ui.state()).hosting!.code;
    await C.ui.unlock({ kind: 'join', code: cc }); await C.ui.join(cc);
    await until(async () => (await B.ui.state()).hosting?.stage === 'asking', 'Bravo asked');
    await B.ui.unlock({ kind: 'add', number: await numberOf(B) }); await B.ui.addDecide(true);
    await until(async () => (await B.ui.state()).devices!.length === 2, 'Bravo has two devices');
    C.ui.joinCancel(); B.ui.addClose();
    await A.ui.addOpen();
    const ac = (await A.ui.state()).hosting!.code;
    await B.ui.unlock({ kind: 'join', code: ac }); await B.ui.join(ac);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'Alpha asked');
    await A.ui.unlock({ kind: 'add', number: await numberOf(A) }); await A.ui.addDecide(true);
    await until(async () => (await B.ui.state()).joining?.stage === 'combine', 'Bravo asked to combine');
    expect(B.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // no confirmation
    expect(await B.ui.unlock({ kind: 'combine', number: '00 00' })).toEqual({ ok: false, failure: { reason: 'question-changed' } }); // not the number shown
    expect(B.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    const shown = (await B.ui.state()).joining!.number!;
    expect(await B.ui.unlock({ kind: 'combine', number: shown })).toEqual({ ok: true });
    expect(B.ui.joinDecide(true).ok).toBe(true);
    expect(B.ui.joinDecide(true)).toMatchObject({ ok: false }); // the slip was spent
  });
  it('F2: a refused removal still spends the confirmation; it never stays fresh for the next action', async () => {
    const { A } = await asking(fakePresence('confirmed'));
    await A.ui.addDecide(false);
    await A.ui.unlock({ kind: 'remove', devices: ['ab'.repeat(16)] });
    expect((await A.ui.state()).unlock!.fresh).toBe(true);
    expect(await A.ui.remove(['ab'.repeat(16)])).toMatchObject({ ok: false, failure: { reason: 'not-an-active-device' } });
    expect((await A.ui.state()).unlock!.fresh).toBe(false);
  });
  it('F2: a failed add (no question) also spends it', async () => {
    const { A } = await asking(fakePresence('confirmed'));
    await A.ui.unlock({ kind: 'add', number: await numberOf(A) });
    await A.ui.addClose();
    expect(await A.ui.addDecide(true)).toMatchObject({ ok: false });
    expect((await A.ui.state()).unlock!.fresh).toBe(false);
  });
  it('F14: a yes is for the number the person saw: a different number is refused and nothing is confirmed', async () => {
    const { A } = await asking(fakePresence('confirmed'));
    const seen = await numberOf(A);
    expect(await A.ui.unlock({ kind: 'add', number: seen === '11 11' ? '22 22' : '11 11' })).toEqual({ ok: false, failure: { reason: 'question-changed' } });
    expect(await A.ui.addDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } });
    expect(await A.ui.unlock({ kind: 'add', number: seen })).toEqual({ ok: true });
  });
  it('F14: a slip given for one pairing is no use once another pairing is the current question', async () => {
    const { A } = await asking(fakePresence('confirmed'));
    const first = await numberOf(A);
    await A.ui.unlock({ kind: 'add', number: first });
    await A.ui.addClose(); // that pairing ends...
    await A.ui.addOpen(); // ...and a new code is opened; a new guest would have a new question
    expect(await A.ui.addDecide(true)).toMatchObject({ ok: false });
    expect((await A.ui.state()).devices).toHaveLength(1);
  });
});

// ---- each platform's reading of its system (programs faked)
const ran: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
const runner = (r: Partial<RunResult>): Run => async (cmd, args, o) => { ran.push({ cmd, args, env: o.env }); return { code: 0, stdout: '', stderr: '', timedOut: false, missing: false, ...r }; };
const sys = (platform: NodeJS.Platform, r: Partial<RunResult>, extra = {}) => systemPresence({ platform, onPhone: () => false, run: runner(r), ...extra });

describe('presence per platform', () => {
  it('linux: pkexec of the built-in action; 0 confirmed, 126 refused, missing or agentless unavailable, timeout refused', async () => {
    expect(await sys('linux', { code: 0 }).confirm('r')).toBe('confirmed');
    expect(ran.at(-1)).toMatchObject({ cmd: 'pkexec', args: ['/usr/bin/true'] });
    expect(await sys('linux', { code: 126 }).confirm('r')).toBe('refused');
    expect(await sys('linux', { code: 127, stderr: 'No authentication agent found.' }).confirm('r')).toBe('unavailable');
    expect(await sys('linux', { code: 126, stderr: 'Error: No authentication agent found' }).confirm('r')).toBe('unavailable');
    expect(await sys('linux', { code: null, missing: true }).confirm('r')).toBe('unavailable');
    expect(await sys('linux', { code: null, timedOut: true }).confirm('r')).toBe('refused');
  });
  it('windows: only a Verified answer confirms; the reason travels in the environment, never in the program', async () => {
    expect(await sys('win32', { stdout: 'result:Verified\r\n' }).confirm('Confirm it is you.')).toBe('confirmed');
    expect(ran.at(-1)!.cmd).toBe('powershell.exe');
    expect(ran.at(-1)!.env).toEqual({ YC_REASON: 'Confirm it is you.' });
    expect(ran.at(-1)!.args.join(' ')).not.toContain('Confirm it is you');
    for (const [out, want] of [['result:Canceled', 'refused'], ['result:RetriesExhausted', 'refused'], ['unavailable:NotConfiguredForUser', 'unavailable'], ['unavailable:DisabledByPolicy', 'unavailable'], ['result:DeviceBusy', 'unavailable'], ['error', 'unavailable'], ['', 'unavailable'], ['result:Verified-ish', 'unavailable']] as const) {
      expect(windowsOutcome(out), out).toBe(want);
    }
    expect(await sys('win32', { code: null, missing: true }).confirm('r')).toBe('unavailable');
    expect(await sys('win32', { timedOut: true, code: null }).confirm('r')).toBe('refused');
  });
  it('mac: Touch ID where there is one; otherwise the system password window; cancel refuses', async () => {
    const ok = { canPromptTouchID: () => true, promptTouchID: async () => undefined };
    const no = { canPromptTouchID: () => true, promptTouchID: async () => { throw new Error('canceled'); } };
    expect(await sys('darwin', {}, { touchId: async () => ok }).confirm('r')).toBe('confirmed');
    expect(await sys('darwin', {}, { touchId: async () => no }).confirm('r')).toBe('refused');
    const none = { canPromptTouchID: () => false, promptTouchID: async () => undefined };
    expect(await sys('darwin', { code: 0 }, { touchId: async () => none }).confirm('r')).toBe('confirmed');
    expect(ran.at(-1)).toMatchObject({ cmd: '/usr/bin/osascript' });
    expect(await sys('darwin', { code: 1, stderr: 'execution error: User canceled. (-128)' }, { touchId: async () => null }).confirm('r')).toBe('refused');
    expect(await sys('darwin', { code: 1, stderr: 'something else' }, { touchId: async () => null }).confirm('r')).toBe('unavailable');
  });
  it('the phone: the app\'s answer, passed through only when it is one of the four words; anything else or an error is unavailable', async () => {
    const phone = (ask: () => Promise<unknown>) => systemPresence({ platform: 'linux', onPhone: () => true, askPhone: ask, run: runner({ code: 0 }) });
    for (const w of ['confirmed', 'refused', 'unavailable', 'no-device-lock'] as const) expect(await phone(async () => w).confirm('r')).toBe(w);
    expect(await phone(async () => 'yes').confirm('r')).toBe('unavailable');
    expect(await phone(async () => ({ ok: true })).confirm('r')).toBe('unavailable');
    expect(await phone(async () => { throw new Error("The phone has no 'presence'."); }).confirm('r')).toBe('unavailable');
    const before = ran.length;
    await phone(async () => 'confirmed').confirm('r');
    expect(ran.length).toBe(before); // the phone's own backend never runs pkexec
  });
  it('another system is unavailable', async () => {
    expect(await sys('freebsd', {}).confirm('r')).toBe('unavailable');
  });
});

// ---- one confirmation per action: the person is asked once for a join, once for a combine, once for an add, once for a removal
describe('one confirmation per action', () => {
  it('a device that is alone joining another set is asked once, for the code it typed', async () => {
    relay = await new FakeRelay().ready();
    const A = await mk('Alpha', fakePresence('confirmed'));
    await A.svc.createSet();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    const pb = fakePresence('confirmed');
    const B = await mk('Bravo', pb);
    await A.ui.addOpen();
    const code = (await A.ui.state()).hosting!.code;
    expect(await B.ui.join(code)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // never zero: a lone device cannot join without it
    expect(await B.ui.unlock({ kind: 'join', code })).toEqual({ ok: true });
    expect((await B.ui.join(code)).ok).toBe(true);
    expect(pb.asked).toEqual(['Confirm it is you to join this device to another set of devices in YouCoded.']);
  });
  it('a device with companions joining another set is asked once in total: at the combine question, not also at the code', async () => {
    relay = await new FakeRelay().ready();
    const pa = fakePresence('confirmed'); const pbb = fakePresence('confirmed');
    const A = await mk('Alpha', pa);
    await A.svc.createSet();
    await until(() => A.svc.status().relay === 'ready', 'Alpha on the relay');
    const B = await mk('Bravo', pbb);
    await B.svc.createSet();
    const C = await mk('Charlie', fakePresence('confirmed'));
    await B.ui.addOpen();
    const cc = (await B.ui.state()).hosting!.code;
    await C.ui.unlock({ kind: 'join', code: cc }); await C.ui.join(cc);
    await until(async () => (await B.ui.state()).hosting?.stage === 'asking', 'Bravo asked');
    await B.ui.unlock({ kind: 'add', number: await numberOf(B) }); await B.ui.addDecide(true);
    await until(async () => (await B.ui.state()).devices!.length === 2, 'Bravo has two devices');
    C.ui.joinCancel(); B.ui.addClose();
    pbb.asked.length = 0; // count from here: Bravo now joins Alpha's set
    await A.ui.addOpen();
    const ac = (await A.ui.state()).hosting!.code;
    expect((await B.ui.join(ac)).ok).toBe(true); // no confirmation at the code step
    expect(pbb.asked).toEqual([]);
    await until(async () => (await A.ui.state()).hosting?.stage === 'asking', 'Alpha asked');
    expect(B.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'error' } }); // never zero: nothing to answer yet, and no yes goes through
    await A.ui.unlock({ kind: 'add', number: await numberOf(A) }); await A.ui.addDecide(true);
    await until(async () => (await B.ui.state()).joining?.stage === 'combine', 'Bravo asked to combine');
    expect(B.ui.joinDecide(true)).toEqual({ ok: false, failure: { reason: 'needs-unlock' } }); // never zero: the yes needs the confirmation
    expect(await B.ui.unlock({ kind: 'combine', number: (await B.ui.state()).joining!.number! })).toEqual({ ok: true });
    expect(B.ui.joinDecide(true).ok).toBe(true);
    expect(pbb.asked).toEqual(['Confirm it is you to combine your devices in YouCoded.']); // ONE for the whole join
    expect(pa.asked).toEqual(['Confirm it is you to add a device to YouCoded.']); // and one on the host side
  });
  it('removing a device asks once', async () => {
    const p = fakePresence('confirmed');
    const { A } = await asking(p);
    await A.ui.unlock({ kind: 'add', number: await numberOf(A) }); await A.ui.addDecide(true);
    await until(async () => (await A.ui.state()).devices!.length === 2, 'two devices');
    p.asked.length = 0;
    const bId = (await A.ui.state()).devices!.find((d) => !d.isThis)!.id;
    await A.ui.removePreview(bId);
    expect(await A.ui.unlock({ kind: 'remove', devices: [bId] })).toEqual({ ok: true });
    expect((await A.ui.remove([bId])).ok).toBe(true);
    expect(p.asked).toEqual(['Confirm it is you to remove a device from YouCoded.']);
  });
});
