// Random sequences of moves (some failing part way), drop-offs, closes and restarts over 2 to 4 devices (random-moves-sim.ts). A short fixed set of seeds in the normal run; many with
//   MESH_SIM_FROM=1000 MESH_SIM_COUNT=500 nice -n 15 npx vitest run tests/mesh/random-moves.test.ts      (from desktop/)
// MESH_SIM_FOCUS=say,move,offline,online narrows the steps to look hard at one area.
// A failure prints its seed and the shortest list of steps that still fails. MESH_SIM_SEED=123 replays one and prints what every device shows after each step.
import { dropTmp } from './helpers';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { MeshService } from '../../src/main/mesh/service';
import { ControlStore } from '../../src/main/mesh/store/control';
import { MeshChats } from '../../src/main/mesh/service-chats';
import { WatchOpens } from '../../src/main/mesh/open-watch';
import { Broken, describeStep, kindOf, run, sequence, shorten, tagDevices, type Sequence, type Step } from './random-moves-sim';

// Fixed step lists: each must keep every promise (the first three fail when their old fix is switched off).
type Move = Extract<Step, { k: 'move' }>;
const move = (by: number, to: number, fault: Move['fault'] = null): Step => ({ k: 'move', by, to, fault, settle: true });
const step = (k: 'finish' | 'say' | 'begin' | 'close' | 'stopped' | 'queue' | 'offline' | 'online' | 'continue' | 'remove' | 'probe' | 'restart', d = -1, settle = true): Step => ({ k, d, settle });
const seq = (devices: number, steps: Step[], skew?: number[]): Sequence => ({ seed: 0, devices, steps, skew });
const KEPT: Array<[string, Sequence]> = [
  ['a start cut off by a restart does not end the tab the new run of the app opened', seq(3, [move(0, 1, 'slow-start'), step('say'), step('say', 1), step('say', 2), step('restart'), step('continue', 1), step('say', 1), step('continue', 0)])],
  ['removing the device that runs a chat keeps what was moved to it', seq(3, [move(-1, 1), step('say'), step('remove', 1)])],
  ['removing the device that just continued a chat still leaves a main chat', seq(4, [step('close', -1), step('continue', 1, false), step('offline', 3, false), step('remove', -1, false)])],
  ['a hand-over made by a device that had not heard of a "Continue here" does not undo it', seq(4, [step('offline', 3), step('continue', 3), move(-1, 2)])],
  ['"Continue here" takes nothing while an old session here will not end', seq(3, [{ k: 'move', by: 0, to: 1, fault: 'old-stuck', settle: false }, step('continue', 0), step('say')])],
  ['a device that continued here offline stops running a chat that moved on', seq(4, [step('offline', 3, false), step('continue', 3), move(-1, 2)])],
  ['a stopped message comes along to the device that continues here', seq(3, [step('say'), step('stopped'), step('offline', 0), step('continue', 2)])],
  ['a move that could not start there keeps every turn written after it', seq(3, [step('say'), move(-1, 1, 'start'), step('say'), step('say'), step('continue', 2)])],
  ['the program closes before the new one starts, and its last words come along', seq(2, [move(-1, 1, 'slow-exit'), step('say')])],
  ['wrong clocks do not refuse a move', seq(2, [step('say'), move(-1, 1)], [0, 2 * 86_400_000])],
  ['removing the device that gave a chat away leaves it with its new owner', seq(3, [move(-1, 1), step('say'), step('remove', 0), step('say')])],
  ['two offline "Continue here"s keep both lines', seq(3, [step('offline', 2, false), step('offline', 1, false), step('continue', 1, false), step('continue', 2, false), step('say', 1, false), step('say', 2, false), step('online', 1, false), step('online', 2)])],
  ['a device that comes back with an old session does not go on running it', seq(3, [step('offline', 0, false), step('continue', 2, false), step('say', 2, false), step('online', 0), move(-1, 0), step('say')])],
  ['both pressed at once, for the same computer: it runs there and both computers show it', seq(2, [step('say'), { k: 'both', to: 1, d: 1, settle: true }, step('say')])],
  ['both pressed at once, for different computers: one runs it and every computer still shows it', seq(3, [move(-1, 1), step('say'), { k: 'both', to: 2, d: 0, settle: true }, step('say')])],
  ['a move asked on the computer that runs the chat keeps its tab there', seq(2, [step('say'), move(0, 1), step('say')])],
  ['what the program writes as it exits is handed over with the chat', seq(2, [step('say'), move(-1, 1, 'slow-exit'), step('say')])],
  ['a chat is handed over only to a computer that already has it', seq(2, [step('say'), move(-1, 1, 'slow-lines'), step('say')])],
  ['a hand-over that lands late is waited for, never answered "still checking"', seq(2, [step('say'), move(-1, 1, 'slow-news'), step('say')])],
  ['the same asked on the receiving computer', seq(2, [step('say'), move(1, 1, 'slow-news'), step('say')])],
  ['a program that is slow to start there is waited for', seq(2, [step('say'), move(-1, 1, 'slow-start'), step('say')])],
  ['a chat taken on while its program was still starting stays on that computer\'s screen', seq(3, [step('say'), { k: 'move', by: -1, to: 1, fault: 'slow-start', settle: false }, step('offline', 1, false), step('continue', 2), step('online', 1)])],
  ['"Continue here" pressed while the computer that has the chat is still starting it waits for the start', seq(3, [step('say'), { k: 'move', by: -1, to: 1, fault: 'slow-start', settle: false }, step('probe', 2, false)])],
  ['a computer without the model is not given the chat', seq(2, [step('say'), move(-1, 1, 'no-model'), step('say')])],
  ['a computer without the project is not given the chat', seq(2, [step('say'), move(-1, 1, 'refuse'), step('say')])],
  // the number is the write at which the old device's app dies: just after it has written the hand-over, before it can answer
  ['a move pressed after "Continue here" holds even when the old device dies before answering', seq(3, [step('continue'), step('probe', 2, false), { k: 'kill', d: -1, after: 12, settle: false }, { k: 'move', by: 1, to: 0, fault: null, settle: false }, step('probe')])],
  ['a chat is not moved away from under a waiting message', seq(2, [step('queue'), move(-1, 1), step('say')])],
  // several presses of "Continue here", by the same and by different devices cut off from each other, then with one of them off or removed (review of move rebuild step 5)
  ['a "Continue here" made offline holds when the device reconnects', seq(2, [step('say'), step('continue', 1), step('say', 1), step('continue', 0), step('say', 0), step('offline', 1), step('continue', 1), step('say', 1), step('online', 1)])],
  ['two offline "Continue here"s: the old holder never takes the chat back by itself', seq(3, [step('say'), step('continue', 1), step('say', 1), step('continue', 0), step('say', 0), step('offline', 1, false), step('offline', 2, false), step('continue', 1, false), step('say', 1, false), step('continue', 2, false), step('say', 2, false), step('online', 1, false), step('online', 2)])],
  ['a second press by the device that lost never brings its lost line back', seq(3, [step('say'), step('offline', 1), step('offline', 2), step('continue', 1), step('say', 1), step('continue', 2), step('say', 2), step('online', 1), step('online', 2), step('continue', 1), step('say', 1), step('continue', 2), step('say', 2), step('offline', 1), step('continue', 0)])],
  ['the same with the losing device removed before the last press', seq(4, [step('say'), step('offline', 1), step('offline', 2), step('continue', 1), step('say', 1), step('continue', 2), step('say', 2), step('say', 2), step('online', 1), step('online', 2), step('continue', 1), step('remove', 1), step('continue', 0)])],
  ['three presses in a row by two devices, neither hearing the other', seq(3, [step('say'), step('offline', 1), step('continue', 1), step('say', 1), step('continue', 0), step('say', 0), step('continue', 2), step('online', 1), step('continue', 1), step('say', 1), step('remove', 2), step('continue', 0)])],
  ['an old copy that will not end is refused before the chat moves', {"seed":40398,"devices":4,"steps":[{"k":"kill","d":2,"after":14,"settle":false},{"k":"offline","d":-1,"settle":true},{"k":"close","d":1,"settle":false},{"k":"close","d":2,"settle":true},{"k":"move","by":-1,"to":2,"fault":"old-stuck","settle":true},{"k":"continue","d":0,"settle":true},{"k":"say","d":0,"settle":true},{"k":"continue","d":1,"settle":true},{"k":"say","d":1,"settle":true},{"k":"offline","d":0,"settle":false},{"k":"continue","d":0,"settle":true},{"k":"say","d":0,"settle":true},{"k":"online","d":0,"settle":true},{"k":"continue","d":-1,"settle":true},{"k":"probe","d":0,"settle":true},{"k":"open","d":-1,"settle":false},{"k":"begin","d":0,"settle":false}]}],
  // Windows: the removed computer's app was killed while saving its removal, and the test waited on the dead app
  ['a computer killed while it saves its own removal learns it after its restart', seq(3, [{ k: 'kill', d: 0, after: 0, on: 'group.bin', settle: false }, step('remove', -1)])],
  ['a tab waiting to follow a chat to a computer that is then removed stays, and follows later', {"seed":40392,"devices":4,"steps":[{"k":"continue","d":2,"settle":true},{"k":"say","d":2,"settle":true},{"k":"continue","d":3,"settle":true},{"k":"say","d":3,"settle":true},{"k":"continue","d":0,"settle":true},{"k":"continue","d":3,"settle":true},{"k":"shut","d":3,"settle":true},{"k":"offline","d":3,"settle":true},{"k":"continue","d":0,"settle":true},{"k":"continue","d":0,"settle":true},{"k":"online","d":3,"settle":true},{"k":"both","to":3,"d":3,"settle":true},{"k":"offline","d":2,"settle":false},{"k":"continue","d":2,"settle":true},{"k":"say","d":2,"settle":true},{"k":"online","d":2,"settle":true},{"k":"finish","d":2,"settle":false},{"k":"say","d":0,"settle":true},{"k":"open","d":-1,"settle":false},{"k":"continue","d":0,"settle":false},{"k":"remove","d":-1,"settle":false}]}],
];

// The stand-ins (random-moves-sim.ts): file operations answer at once, on the same real files in the same order; signatures are a hash of the public key and the message.
vi.mock('node:fs/promises', async () => { const m = await import('./sim-fs'); return { ...m.promises, default: m.promises }; });
vi.mock('fs/promises', async () => { const m = await import('./sim-fs'); return { ...m.promises, default: m.promises }; });
vi.mock('../../src/main/mesh/crypto/curves', async (original) => {
  const real = await original<typeof import('../../src/main/mesh/crypto/curves')>(); const { createHash, timingSafeEqual } = await import('node:crypto');
  const pubs = new Map<string, Buffer>();
  const pubOf = (seed: Uint8Array): Buffer => { const k = Buffer.from(seed).toString('latin1'); let p = pubs.get(k); if (!p) pubs.set(k, (p = real.ed25519PublicFromSeed(seed))); return p; };
  const mac = (pub: Uint8Array, msg: Uint8Array): Buffer => createHash('sha512').update(pub).update(msg).digest();
  return { ...real, ed25519Sign: (seed: Uint8Array, msg: Uint8Array) => mac(pubOf(seed), msg), ed25519Verify: (pub: Uint8Array, msg: Uint8Array, sig: Uint8Array) => sig.length === 64 && timingSafeEqual(mac(pub, msg), sig) };
});

beforeEach(async () => { const { promises } = await import('./sim-fs'); vi.spyOn(fs, 'promises', 'get').mockReturnValue(promises as never); tagDevices(); });
afterEach(() => { vi.restoreAllMocks(); });

const SHORT = [4076, 4143, 4188, 4192, 4209, 30002, 501, 3, 11, 800083, 800113, 800159, 800163, 700104, 25, 29, 57];
const env = process.env;
// a failure prints its whole sequence; MESH_SIM_SEQ='<that line>' runs exactly it again
const seeds = env.MESH_SIM_SEQ ? [(JSON.parse(env.MESH_SIM_SEQ) as Sequence).seed] : env.MESH_SIM_SEED ? [Number(env.MESH_SIM_SEED)] : env.MESH_SIM_COUNT ? Array.from({ length: Number(env.MESH_SIM_COUNT) }, (_, i) => Number(env.MESH_SIM_FROM ?? 0) + i) : SHORT;
const names = (s: Sequence): string => ['A', 'B', 'C'].slice(0, s.devices).map((d, i) => `${d}=${s.skew?.[i] ?? 0}`).join(' ');
const say = (line: string): void => { if (env.MESH_SIM_OUT) fs.appendFileSync(env.MESH_SIM_OUT, `${line}\n`); else process.stdout.write(`${line}\n`); };

describe('random moves between devices', () => {
  if (!env.MESH_SIM_SEED && !env.MESH_SIM_COUNT) {
    for (const [name, one] of KEPT) for (const kind of ['claude', 'native'] as const) it(`${name} (${kind} chat)`, async () => { await run({ ...one, kind }, env.TRACEK ? say : undefined); }, 120_000);
    // B had an older copy open from before linking, the chat's computer is removed, and a reply is being written in that copy when the chat is moved onto B
    for (const kind of ['claude', 'native'] as const) it(`a move onto a copy still writing a reply waits for the reply, then goes through, and the reply is kept (${kind} chat)`, async () => {
      const seen: string[] = [];
      await run({ ...seq(3, [step('remove'), step('begin', 0, false), move(1, 0), step('finish', 0), move(1, 0)]), both: 'less', kind }, (l) => { seen.push(l); });
      // (`reply-running` is the answer the move window waits on: pending-move.ts presses again until the reply has ended)
      expect(seen.filter((l) => l.includes('->')).map((l) => l.trim()).slice(0, 2)).toEqual(['-> {"ok":false,"reason":"reply-running"}', '-> {"ok":true}']);
    }, 120_000);
    for (const kind of ['claude', 'native'] as const) it(`the window that pressed "Continue here" gets the program the hand-over started, not a second one (${kind} chat)`, async () => {
      const seen: string[] = [];
      await run({ ...seq(2, [step('say'), step('continue', 1), step('say', 1)]), kind }, (l) => { seen.push(l); });
      const press = seen.slice(seen.findIndex((l) => l.startsWith('2. ')), seen.findIndex((l) => l.startsWith('3. ')));
      expect(press.some((l) => l.includes('-> {"ok":true')), press.join('\n')).toBe(true);
      expect(press.filter((l) => l.includes(' resumes ')), press.join('\n')).toHaveLength(1);
    }, 120_000);
    // on two real computers: a waiting message was answered seconds before the move went through, and the copy that arrived held neither
    it('a message answered while the chat is being moved arrives with it, on every screen', async () => {
      const seen: string[] = [];
      await run(seq(2, [step('say'), move(-1, 1, 'answers-first'), step('say')]), (l) => { seen.push(l); });
      expect(seen.some((l) => l.includes('-> {"ok":true}')), 'the move went through').toBe(true);
      expect(seen.some((l) => l.includes('«p3»«r3»') && l.includes('B resumes')), 'the new program starts from a file holding the message and its answer').toBe(true);
    }, 120_000);
    for (const both of ['same', 'less', 'more'] as const) for (const shut of [[], ['A'], ['B'], ['A', 'B']]) it(`a chat two computers already had (B holds ${both === 'same' ? 'the same' : both}), closed on ${shut.join(' and ') || 'neither'}, pairs cleanly${shut.length === 1 ? ' and one computer keeps it' : ''}`, async () => { await run({ ...seq(2, [step('say')]), both, shut }); }, 120_000);
    // the checks themselves: a "Continue here" that is broken must not pass, with right clocks or wrong ones (and the same steps unbroken do)
    for (const skew of [undefined, [0, 2 * 86_400_000]]) it(`passes unbroken${skew ? ', with wrong clocks' : ''}`, async () => { await run(seq(2, [step('say'), move(-1, 1), step('say')], skew)); }, 120_000);
    for (const [how, answer] of [
      ['always refuses', async () => ({ ok: false as const, failure: { reason: 'error' as const } })],
      ['always crashes', async () => { throw new Error('boom'); }],
      ['always says "still checking"', async () => ({ ok: false as const, failure: { reason: 'chat-checking' as const } })],
    ] as const) for (const skew of [undefined, [0, 2 * 86_400_000]]) {
      it(`catches a "Continue here" that ${how}${skew ? ', with wrong clocks' : ''}`, async () => {
        vi.spyOn(MeshDevicesUi.prototype, 'continueHere').mockImplementation(answer);
        await expect(run(seq(2, [step('say'), move(-1, 1), step('say')], skew))).rejects.toThrow(/continue-refused|threw|way-fails|unnamed-error/);
      }, 120_000);
    }
  }
  it(`${seeds.length} seeded sequences keep every promise`, async () => {
    const failed: string[] = []; const shortened = new Set<string>(); let clean = 0;
    for (const seed of seeds) {
      const seq = env.MESH_SIM_SEQ ? JSON.parse(env.MESH_SIM_SEQ) as Sequence : { ...sequence(seed, env.MESH_SIM_FOCUS?.split(',')), ...(env.MESH_SIM_KIND ? { kind: env.MESH_SIM_KIND as 'claude' | 'native' } : {}) };
      try {
        await run(seq, env.MESH_SIM_SEED ? say : undefined); clean++; dropTmp();   // a failed seed's folders stay until the test ends
      } catch (first) {
        // wrong clocks must change nothing: the same steps with right clocks say whether they were the cause
        let e = first;
        if (seq.skew?.some(Boolean)) { try { await run({ ...seq, skew: undefined }); e = new Broken(`clock:${kindOf(first)}`, `passes with right clocks (skew ${seq.skew.join(',')})`); } catch { /* benign: fails without the skew too: the clocks are not the cause */ } }
        const kind = kindOf(e);
        // everything a replay needs: the steps with each device's clock error, and the order the relay delivered in (kept in a file that outlives the run)
        // (one folder up: the test run's own temp folder is deleted when it ends)
        const log = path.join(path.dirname(os.tmpdir()), `mesh-sim-seed-${seed}-${process.pid}.log`);
        fs.writeFileSync(log, [`MESH_SIM_SEQ='${JSON.stringify(seq)}'`, `clock error by device, ms: ${names(seq)}`, `first failure: ${(first as Error).stack}`, '', 'relay traffic of the failing run:', ...((first as { traffic?: string[] }).traffic ?? [])].join('\n'));
        say(`REPLAY seed ${seed}: MESH_SIM_SEQ='${JSON.stringify(seq)}'\n  clock error, ms: ${names(seq)}\n  full report with the order of deliveries: ${log}`);
        // only the first few of a kind are shortened: that is what takes the time
        const nth = [...shortened].filter((x) => x.startsWith(`${kind}#`)).length;
        const small = nth < Number(env.MESH_SIM_SHORTEN ?? 2) && !env.MESH_SIM_SEED ? (shortened.add(`${kind}#${seed}`), await shorten(seq, kind)) : null;
        const line = `seed ${seed} (${seq.devices} devices${seq.skew ? ', wrong clocks' : ''}) ${(e as Error).message.split('\n')[0]}${small ? `\n    shortest: ${small.steps.map(describeStep).join(' ; ')}` : ''}`;
        failed.push(line); say(`FAIL ${line}`);
        if (env.MESH_SIM_STOP || kind.includes('ENOSPC')) break;
      }
      if (env.MESH_SIM_OUT) say(`ran ${seed} clean=${clean} failed=${failed.length}`);
    }
    expect(failed, failed.join('\n')).toEqual([]);
  }, 24 * 3_600_000);
});

// Seed 4143, forced: the record of who has the chat is written, and the small note kept beside it (how many entries there are) is refused at that moment
describe('a note beside the hand-over record that cannot be written', () => {
  it.each(['claude', 'native'] as const)('does not turn a "Continue here" that happened into "something went wrong" (%s chat)', async (kind) => {
    type Store = { writeAnchor(...a: unknown[]): Promise<void> };
    const proto = ControlStore.prototype as unknown as Store; const real = proto.writeAnchor; const press = MeshDevicesUi.prototype.continueHere;
    let armed = false, refused = 0;
    vi.spyOn(MeshDevicesUi.prototype, 'continueHere').mockImplementation(async function (this: MeshDevicesUi, ...a) { armed = !refused; return press.apply(this, a); });
    vi.spyOn(proto, 'writeAnchor').mockImplementation(async function (this: Store, ...a) { if (armed) { armed = false; refused++; throw Object.assign(new Error('EPERM (simulated)'), { code: 'EPERM' }); } return real.apply(this, a); });
    await run({ ...seq(2, [step('say'), step('continue', 1), step('say', 1)]), kind });
    expect(refused).toBe(1);
  }, 120_000);
});

// Seed 52358 (once in 600 tries), forced: B still has the chat open from before pairing; C runs it. "Continue here" on B and "Move to A" on C are pressed
// together, and A's press reaches B while B is still receiving the chat: before B has closed its old copy, or after it and before B's program is up.
describe('a press that takes the chat onward while it is still arriving', () => {
  it.each(['before', 'after'] as const)('leaves a tab on the computer with the old copy (%s it was closed)', async (when) => {
    const later = (svc: unknown, ms: number): Promise<void> => new Promise((done) => { (svc as { o: { clock: { setTimeout(fn: () => void, ms: number): void } } }).o.clock.setTimeout(done, ms); });
    type Held = { onControlChanged(chat: string): Promise<void>; sideFilesBeforeStart(chat: string, ms: number, began?: unknown): Promise<boolean> };
    const proto = MeshChats.prototype as unknown as Held;
    const realMove = MeshService.prototype.moveChatTo;
    let both = false, arriving = '', held = false;
    vi.spyOn(MeshService.prototype, 'moveChatTo').mockImplementation(async function (this: MeshService, to, chat, check, model, o) {
      if (!check && to !== this.status().deviceId && !both) { both = true; await later(this, 3_000); }
      else if (!check && both) arriving = this.status().deviceId;
      return realMove.call(this, to, chat, check, model, o);
    });
    const hold = async (svc: MeshService): Promise<void> => { if (!held && arriving === svc.status().deviceId) { held = true; await later(svc, 12_000); } };
    if (when === 'before') {
      const real = proto.onControlChanged;
      vi.spyOn(proto, 'onControlChanged').mockImplementation(async function (this: MeshChats, chat: string) { await hold(this.mesh); return real.call(this, chat); });
    } else {
      const real = proto.sideFilesBeforeStart;
      vi.spyOn(proto, 'sideFilesBeforeStart').mockImplementation(async function (this: MeshChats, chat: string, ms: number, began?: unknown) { if (began) await hold(this.mesh); return real.call(this, chat, ms, began); });
    }
    const opens = vi.spyOn(WatchOpens.prototype, 'open');
    await run({ seed: 2, devices: 4, both: 'same', steps: [step('continue', 0), step('say', 0), step('continue', 2), step('say', 2), { k: 'both', to: 0, d: 1, settle: true }] });
    expect(held, 'the arrival was held').toBe(true);
    expect(opens, 'the closed tab is named, so the window swaps it').toHaveBeenCalledWith(expect.stringMatching(/^claude-code:/), expect.anything(), expect.stringMatching(/^app-/));
  }, 300_000);
});

// The chat arrives, and writing it into the file the assistant reads is refused for a moment (a file held by another program, a full disk): no program may start on the older file
describe('a chat file that cannot be written while the app runs', () => {
  it.each(['claude', 'native'] as const)('starts no program on the older text, and the chat moves once the write works (%s chat)', async (kind) => {
    await run({ seed: 2, devices: 3, both: 'same', kind, steps: [step('say', 0), { k: 'write-fail', d: 1, chat: true, after: 0, times: 8, settle: true }, step('continue', 1), step('say', 1), step('continue', 1), step('say', 1)] });
  }, 120_000);
});
