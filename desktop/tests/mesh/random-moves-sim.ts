// A seeded random simulator of one chat moving between 2 to 4 devices: REAL MeshServices on a virtual clock (service-world.ts), a stand-in for the app and Claude Code on each device, random steps and faults, and
// promises checked as it goes. A sequence is a seed: the steps are made from it up front (a step that cannot be done where it lands does nothing), so a failing one can be shortened by dropping steps.
//
// WHAT IT IS ALLOWED TO KNOW, so that it can judge a rebuilt move unchanged: what a person can see and do (the chat list's rows, their copies, who owns the chat, move / Continue here / open / close) and what the
// app is told to do (start and end a session, refuse a send). Everything read from the engine goes through `view`. The few places tied to today's design say TIED TO TODAY.
//
// THE PROMISES, and the name a broken one fails by:
//   message-lost / reply-lost    every message sent and reply finished is on some screen's copy (main or second), except what only a lost or removed device ever had
//   late-write-lost              so is a line the program wrote while closing or just after
//   closing-lines-left-behind    and with nothing cut off, it is in the main chat
//   doubled / out-of-order / rows
//   left-main / not-in-main      what was in the main chat stays; where nothing was ever cut off, everything is in it
//   disagree / two-running       once quiet, one main chat and at most one program
//   started-before-old-exited    no hand-over without proof of exit: no program starts while a connected device's program still runs
//   final-line-not-handed        what is handed over, and the file the new program starts from, hold every line the old one had written when it exited
//   given-to-one-that-cannot-run-it   a device missing the project or the model is refused BEFORE the chat is handed over
//   said-moved-before-it-ran     a move answers "done" only once the program on the new device is up
//   handed-before-it-arrived     the receiver has the copy before the chat is handed to it
//   runs-what-it-does-not-own    once quiet, no program runs where the chat's log names another device
//   stuck-session-takes-messages a session that will not end takes no new messages
//   runs-an-old-copy             nor where the HISTORY HANDED TO THE ASSISTANT lacks turns of the main chat (it began before the chat went elsewhere and came back, or its record was not found)
//   moved-with-a-message-waiting a chat is not moved away from under a message waiting to be sent
//   continue-beaten              a person's "Continue here" is not undone by a hand-over made by a device that did not know of it
//   tab-lost                     a tab never leaves the screen by itself: where the chat runs, every computer that had it open ends up showing it (running or watched); its old tab stays meanwhile
//   dishonest                    "moved" means it runs there; a refusal starts nothing there
//   refused-but-owner-changed    and leaves the owner as it was
//   never-settles / refused-for-ever / hung
//   no-way / way-fails           on every device a typed message is accepted, or the app offers "Continue here", which works, and then it is
//   muted-at-pairing             two devices that already had the chat are never muted while it is first compared
//   out-but-gated                a device removed from the Mesh, or that left it, uses its own chat as if it had none, also after a restart
//   clock:<name>                 (the test file) wrong clocks change nothing: the same steps pass with right clocks
//
// WHAT DIFFERS BETWEEN THE DEVICES, as for real people: each has its own home folder and keeps the project in its own place. Odd seeds are built-in chats (the assistant's real session store and
// history rebuild), even ones Claude Code chats. A program finds its record only under this device's own folder for the project, as the real ones do.
//
// WHAT IS STOOD IN: file operations answer at once (sim-fs.ts) and signatures are a cheap stand-in (the test file); both are exercised by their own tests and neither decides anything about a move.
import { HostChange } from '../../src/main/mesh/host-change';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { createResumeAdmission } from '../../src/main/conversations/resume-admission';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { bindMeshHost, bindMeshWatcher, notifyTranscriptStart } from '../../src/main/mesh/watch/app-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { followMove } from '../../src/renderer/components/mesh/MoveChat';
import { MemoryCarrier } from './carrier-memory';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { NativeHome } from '../../src/main/native-home';
import { SessionStore } from '../../src/main/harness/session-store';
import { rebuildHistory } from '../../src/main/harness/history-rebuild';
import { ccProjectSlug, nativeStoreSlug } from '../../src/main/slug-encoding';
import type { TranscriptEvent } from '../../src/shared/types';
import { serviceWorld, Virtual, type SDev } from './service-world';
import { hooks } from './sim-fs';
import { dropLockAsIfProcessDied } from '../../src/main/mesh/store/lock';

const SESSION = 'a41c7d02-93be-4f15-8c6a-0d2e5b7f9a13';
/** One line of a chat: Claude Code's raw line, or the built-in assistant's event (written through its real session store). */
type Line = Buffer | TranscriptEvent;
const NAMES = ['A', 'B', 'C', 'D'];

// Faults of a move. 'refuse': the new device cannot take it. 'start': it fails to start there (after the move). 'old-drops' / 'new-drops': that device loses the network as its session is ended / started.
// 'old-wont-end': ending the old session fails once. 'old-stuck': it fails every time until the end of the sequence. 'slow-exit': the program takes long to exit and writes while closing. 'late-write': something the program started writes just after it exited. 'slow-lines': it writes while closing, and the chat's lines reach the others late.
// 'slow-news': what the old device stores lands later than a device waits for it (the hand-over entry). 'slow-start': the program takes long to come up there. 'no-model': the new device lacks the chat's model.
// 'mute-target' / 'mute-old': nothing the new / old device sends on the live line arrives during the move (its answers, a readiness one included, are lost).
const FAULTS = ['refuse', 'start', 'old-drops', 'new-drops', 'old-wont-end', 'old-stuck', 'slow-exit', 'late-write', 'mute-target', 'mute-old'] as const;
/** Only in written-out cases, never drawn by chance. 'answers-first': the program is handed a waiting message and answers it after the new device said it is ready, before it is ended. */
type Fault = typeof FAULTS[number] | 'answers-first' | 'slow-lines' | 'slow-news' | 'slow-start' | 'no-model';
export type Step =
  // 'die': the chat's program ends by itself and its app starts it again, in the same tab (other devices may be watching it).
  // 'queue': a message is left waiting in that app (typed while it was busy); it is sent with the next thing said there.
  | { k: 'say' | 'unanswered' | 'stopped' | 'begin' | 'tool' | 'finish' | 'queue' | 'close' | 'open' | 'offline' | 'online' | 'restart' | 'die' | 'shut' | 'old'; d: number; settle: boolean }
  | { k: 'move'; by: number; to: number; fault: Fault | null; settle: boolean }
  // two presses at the same moment: "Move to X" on the computer that runs the chat, and "Continue here" on `d` (X itself, or a third computer)
  | { k: 'both'; to: number; d: number; settle: boolean }
  // 'probe': type on a device; where the app refuses, take the way it offers, then type.
  | { k: 'continue' | 'remove' | 'lose' | 'probe'; d: number; settle: boolean }
  // 'lag': what this device sends arrives late and out of order (0 = on time again). 'kill': its app dies just before its n-th write to disk from now, and is started again after that step.
  | { k: 'lag'; d: number; ms: number; settle: boolean }
  | { k: 'kill'; d: number; after: number; settle: boolean; /** written-out cases only: count writes to files of this name, so the kill lands on the same save on every computer */ on?: string }
  // 'write-fail': writes of this device are refused and its app runs on: the next `times` of the chat's own files, or one other write after `after` of them
  | { k: 'write-fail'; d: number; chat: boolean; after: number; times: number; settle: boolean }
  | { k: 'wait'; d: number; settle: boolean };
/** `skew`: how wrong each device's clock is, in ms (all 0: right clocks). */
/** `both`: B already had the chat before pairing (the same lines, fewer or more). */
export interface Sequence { /** left out: by the seed */ kind?: 'claude' | 'native'; seed: number; devices: number; steps: Step[]; skew?: number[]; both?: 'same' | 'less' | 'more'; /** with `both`: the devices whose copy is closed when they pair */ shut?: string[] }
const SKEWS = [0, 0, 90_000, -90_000, 3 * 3_600_000, -3 * 3_600_000, 2 * 86_400_000, -2 * 86_400_000];

// mulberry32: the same numbers from the same seed on every machine
const rng = (seed: number): (() => number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const WEIGHTS: Array<[Step['k'], number]> = [['say', 18], ['unanswered', 4], ['stopped', 4], ['begin', 4], ['tool', 3], ['finish', 6], ['close', 5], ['open', 5], ['move', 18], ['continue', 9], ['probe', 9], ['offline', 8], ['online', 9], ['restart', 2], ['die', 3], ['remove', 1], ['wait', 4], ['lag', 3], ['kill', 3], ['lose', 1], ['queue', 3]];
/** `focus`: only these kinds of step, and more of the moves failing: to look hard at one area. */
export function sequence(seed: number, focus?: string[], steps = 16): Sequence {
  const r = rng(seed); const n = (m: number): number => Math.floor(r() * m);
  // MESH_SIM_OLD=1: also put a device's whole profile back as it was after the first turn (a restored backup); left out otherwise, so seeds keep their steps
  const all: Array<[Step['k'], number]> = process.env.MESH_SIM_OLD ? [...WEIGHTS, ['old', 9]] : WEIGHTS;
  const weights = focus ? all.filter(([k]) => focus.includes(k)) : all; const faults = focus ? 0.5 : 0.3;
  const devices = focus ? 3 + n(2) : 2 + n(3); const total = weights.reduce((s, [, w]) => s + w, 0);
  const out: Step[] = [];
  for (let i = 0; i < 4 + n(steps - 3); i++) {
    let x = r() * total; const k = weights.find(([, w]) => (x -= w) < 0)![0];
    const settle = r() < 0.6;
    // half the steps are aimed at whichever device has the chat open then (-1): that is where the trouble is
    const d = r() < 0.5 ? -1 : n(devices);
    if (k === 'move') out.push({ k, by: d, to: n(devices), fault: r() < faults ? FAULTS[n(FAULTS.length)] : null, settle });
    else if (k === 'lag') out.push({ k, d, ms: r() < 0.3 ? 0 : 200 + n(20_000), settle });
    else if (k === 'kill') out.push({ k, d, after: n(30), settle });
    else out.push({ k, d, settle } as Step);
  }
  // WHY put in on purpose: "Continue here" pressed again and again, then by a device that is offline, is where a chat was taken back by itself; chance alone rarely builds it
  if (!focus && r() < 0.3) {
    const a = n(devices); const b = (a + 1 + n(devices - 1)) % devices;
    const k = (kind: 'say' | 'continue' | 'offline' | 'online', d: number): Step => ({ k: kind, d, settle: true });
    out.splice(n(out.length + 1), 0, k('continue', b), k('say', b), k('continue', a), k('say', a), { ...k('offline', b), settle: false }, k('continue', b), k('say', b), k('online', b));
  }
  // (from its own numbers, so that the steps a seed made before stay the same)
  const two = rng(seed ^ 0x5b0c);
  if (!focus && two() < 0.35) { const a = Math.floor(two() * devices); out.splice(Math.floor(two() * (out.length + 1)), 0, { k: 'both', to: a, d: two() < 0.6 ? a : Math.floor(two() * devices), settle: two() < 0.7 }); }
  // (more moves whose program writes on its way out: lines written between the first and the last reading of its file)
  const out2 = rng(seed ^ 0x17c3);
  for (const s of out) if (s.k === 'move' && !s.fault && out2() < 0.2) s.fault = (['slow-exit', 'answers-first', 'slow-lines'] as const)[Math.floor(out2() * 3)];
  const out3 = rng(seed ^ 0x2b41);
  for (const s of out) if (s.k === 'move' && !s.fault && out3() < 0.25) s.fault = (['slow-news', 'slow-start', 'no-model'] as const)[Math.floor(out3() * 3)];
  // (from its own numbers again) a chat taken, taken back, closed by its person there, that computer switched off, and asked for again: a close must not outlive the press it was about
  const four = rng(seed ^ 0x3d71);
  if (!focus && four() < 0.2) {
    const a = Math.floor(four() * devices); const b = (a + 1 + Math.floor(four() * (devices - 1))) % devices;
    const k = (kind: 'continue' | 'shut' | 'offline' | 'online', d: number): Step => ({ k: kind, d, settle: true });
    out.splice(Math.floor(four() * (out.length + 1)), 0, k('continue', b), k('continue', a), k('shut', a), k('offline', a), k('continue', b), k('continue', b), k('online', a));
  }
  // (from its own numbers again) a disk that refuses a write while the app keeps running: the chat's own file a few times in a row, or any one write
  const five = rng(seed ^ 0x4e9d);
  if (!focus && five() < 0.4) { const chat = five() < 0.6; out.splice(Math.floor(five() * (out.length + 1)), 0, { k: 'write-fail', d: five() < 0.5 ? -1 : Math.floor(five() * devices), chat, after: chat ? 0 : Math.floor(five() * 30), times: chat ? 1 + Math.floor(five() * 4) : 1, settle: five() < 0.6 }); }
  // half the sequences have wrong clocks
  const skew = r() < 0.5 ? Array.from({ length: devices }, () => SKEWS[n(SKEWS.length)]) : undefined;
  const both = !focus && r() < 0.3 ? (['same', 'less', 'more'] as const)[n(3)] : undefined;
  return { seed, devices, steps: out, skew, both };
}
const whom = (i: number): string => (i < 0 ? 'the running device' : NAMES[i]);
export const describeStep = (s: Step): string => (s.k === 'both' ? `at once: move to ${NAMES[s.to]} on the running device, Continue here on ${whom(s.d)}` : s.k === 'move' ? `move to ${NAMES[s.to]} asked on ${whom(s.by)}${s.fault ? ` (fails: ${s.fault})` : ''}` : `${s.k} ${s.k === 'wait' ? '' : whom(s.d)}${s.k === 'kill' ? ` before write ${s.after}` : s.k === 'lag' ? ` by ${s.ms} ms` : s.k === 'write-fail' ? (s.chat ? ` the chat's file, ${s.times} times` : ` after ${s.after}`) : ''}`) + (s.settle ? '' : ' [no wait]');

// ---------------------------------------------------------------- which device a call into the app belongs to (the same way move-late-news.test.ts does it)
const who = new AsyncLocalStorage<string>();
// which run of a device's app a piece of work belongs to ("A:2"): what a killed run started goes on failing to reach the disk, even after the app is running again
const born = new AsyncLocalStorage<string>();
/** Run `fn` as device `d` (what the app is asked inside it belongs to that device); deviceNow says which one is asking. Needs tagDevices(). */
export const onDevice = <T>(d: string, fn: () => T): T => who.run(d, fn);
export const deviceNow = (): string => who.getStore()!;
export function tagDevices(): void {
  for (const k of ['onPass', 'onRing', 'onConnected', 'onPresence'] as const) {
    const real = MemoryCarrier.prototype[k] as (this: MemoryCarrier, cb: (...a: unknown[]) => void) => void;
    vi.spyOn(MemoryCarrier.prototype, k).mockImplementation(function (this: MemoryCarrier, cb: (...a: unknown[]) => void) { const dev = this.dev; const g = born.getStore(); real.call(this, (...a: unknown[]) => who.run(dev, () => (g ? born.run(g, () => cb(...a)) : cb(...a)))); } as never);
  }
  const timer = Virtual.prototype.setTimeout;
  vi.spyOn(Virtual.prototype, 'setTimeout').mockImplementation(function (this: Virtual, fn: () => void, ms: number) { return timer.call(this, AsyncResource.bind(fn), ms); });
}

interface App { /** the record its program was started from */ from?: string; /** which program this is (each start is another) */ program?: number; /** says that it started, if it has not yet */ report?: (() => Promise<void>) | null; wasStuck?: boolean; /** the conversation its program was started from */ resumed?: string; /** what its window's tab of the chat shows */ tab?: 'run' | 'watch' | null; /** it had the chat open and its person has not closed it */ wants?: boolean; open: boolean; replying: boolean; file: string | null; fault: Fault | null; waiting?: boolean; /** its program is in the middle of exiting */ closing?: boolean }
interface Mark { id: string; on: string }
export class Broken extends Error { constructor(readonly kind: string, detail: string) { super(`${kind}: ${detail}`); } }
const marksOf = (text: string): string[] => text.match(/«[pr]\d+»/g) ?? [];
const order = (m: string): number => Number(m.slice(2, -1)) * 2 + (m[1] === 'r' ? 1 : 0);

export async function run(seq: Sequence, trace?: (line: string) => void): Promise<void> {
  const names = NAMES.slice(0, seq.devices);
  const native = (seq.kind ?? (seq.seed % 2 ? 'native' : 'claude')) === 'native';
  const CHAT = `${native ? 'native' : 'claude-code'}:${SESSION}`;
  const W = serviceWorld(names);
  // what the relay did, in order, for the report of a failure (times are the test's own clock; a device's clock is that plus its `skew`)
  const traffic: string[] = [];
  // (for a lost tab, which fails about once in 300 tries: kept so that run explains itself)
  const tabHistory: string[] = [];
  W.hub.watch = (what, from, to, group, note) => { traffic.push(`${W.clock.now()} ${what} ${from}->${to} ${group.slice(0, 12)} ${note}`); };
  const dev: Record<string, SDev> = {}; const app: Record<string, App> = {};
  const removed = new Set<string>(); const written: Mark[] = []; const unclosed = new Set<string>(); const exempt = new Set<string>(); const inMain = new Set<string>();
  let cut = false; let everCut = false; let n = 0;
  /** Lines written before this were judged while a device was cut off; only later ones must be in the main chat again. */
  let judgedFrom = 0;
  const lost = new Set<string>();
  const seenBy: Record<string, Set<string>> = {};   // mark -> the devices whose screens showed it (what only one device ever had goes with it)
  const lateMarks = new Set<string>();
  /** Written after the program had exited, by something it started: kept and shown, but no hand-over written before it can hold it. */
  const afterExit = new Set<string>();
  const skew = (d: string | undefined): number => seq.skew?.[NAMES.indexOf(d ?? '')] ?? 0;
  /** What broke inside a call into the app (the product swallows a throw there), raised after the step. */
  let broke: Broken | null = null;
  const breaks = (kind: string, detail: string): void => { broke ??= new Broken(kind, detail); };
  /** Faults: the device whose app dies before its n-th write; the devices that are dead until restarted. */
  const armed: Record<string, number> = {}; const armedOn: Record<string, string | undefined> = {}; const refusing: Record<string, { chat: boolean; after: number; times: number }> = {}; const dead = new Set<string>();
  /** The devices that have started writing a hand-over during this move. */
  const handed = new Set<string>();
  /** The session that was ended during the current step: what its file held when it exited. */
  let exited: { d: string; marks: string[] } | null = null;
  /** The last "Continue here" that worked, and the devices that have seen it. */
  let claim: { on: string; aware: Set<string> } | null = null;
  /** Two "Continue here"s were made without knowing of each other and are not settled yet. */
  let rivals = false;
  const live = (): string[] => names.filter((x) => !removed.has(x) && !lost.has(x));
  const runs: Record<string, number> = {}; const killedRuns = new Set<string>();
  const runOf = (d: string): string => `${d}:${runs[d] ?? 0}`;
  const as = <T>(d: string, fn: () => T): T => who.run(d, () => born.run(runOf(d), fn));
  const here = (): App | undefined => app[who.getStore() ?? ''];
  const idOf = (d: string): string => dev[d].svc.status().deviceId;
  const online = (d: string): boolean => dev[d].carrier.online;
  const textOf = async (d: string, version: string, lines: number): Promise<string> => Buffer.concat(await dev[d].svc.chatLines(version, 0, lines)).toString('utf8');

  /** THE ONE PLACE the chat's state is read from the engine: what that device's chat list shows. */
  const view = async (d: string): Promise<{ rows: number; host: string | null; copies: Array<{ main: boolean; id: string; marks: string[] }> }> => {
    const rows = (await dev[d].svc.chats()).filter((r) => r.chatId === CHAT); const r = rows[0];
    // (a copy this device has only heard of holds no lines yet and cannot be read)
    const copies = await Promise.all((r?.versions ?? []).map(async (v) => ({ main: v.version === r.mainVersion, id: v.version.slice(0, 6), marks: v.lines ? marksOf(await textOf(d, v.version, v.lines)) : [] })));
    return { rows: rows.length, host: r?.hostDeviceName ?? null, copies };
  };
  const hostOf = async (d: string): Promise<string | null> => (await view(d)).host;
  const mainOf = async (d: string): Promise<string> => (await view(d)).copies.find((c) => c.main)?.marks.join('') ?? '';

  /** This device's own folder for the one project. */
  const folder: Record<string, string> = {};
  const recordDir = (d: string): string => path.join(native ? dev[d].nativeDir : dev[d].claudeDir, (native ? nativeStoreSlug : ccProjectSlug)(folder[d]));
  /** The records a program on `d` can find: under its own folder for the project, nowhere else. */
  const chatFiles = (d: string): string[] => (fs.existsSync(recordDir(d)) ? fs.readdirSync(recordDir(d)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(recordDir(d), f)) : []);
  const store = (d: string): SessionStore => new SessionStore(new NativeHome(dev[d].home));
  /** The turns the assistant is GIVEN as history by a program on `d` writing `file`. */
  const given = (d: string, file: string): string[] => {
    if (!fs.existsSync(file)) return [];
    return marksOf(native ? JSON.stringify(rebuildHistory(store(d).readEvents(SESSION, folder[d]))) : fs.readFileSync(file, 'utf8'));
  };
  const write = async (d: string, lines: Line[]): Promise<void> => {
    const died = dead.has(d);
    await app[d].report?.();
    // (the app was killed while it heard the program had started: its program is gone with it and writes nothing)
    if (!died && dead.has(d)) { for (const id of marksOf(native ? JSON.stringify(lines) : Buffer.concat(lines as Buffer[]).toString())) exempt.add(id); return; }
    if (!native) { fs.appendFileSync(app[d].file!, Buffer.concat(lines as Buffer[])); return; }
    for (const e of lines as TranscriptEvent[]) await store(d).append(folder[d], e);
  };
  const event = (type: string, data: object): TranscriptEvent => ({ type, sessionId: SESSION, uuid: randomUUID(), timestamp: W.clock.now(), data }) as unknown as TranscriptEvent;
  /** What the app does on "resume": a fresh file under a fresh id that starts as a copy of the resumed one, and says which file the session writes. */
  // WHY the app's REAL once-only gate: a hand-over starts the program itself and the window then resumes the same conversation. The app answers with the running session; a second program would write a file the Mesh does not follow.
  let programs = 0;
  const gates: Record<string, ReturnType<typeof createResumeAdmission<true>>> = {};
  const gate = (d: string): ReturnType<typeof createResumeAdmission<true>> => (gates[d] ??= createResumeAdmission<true>({
    acquire: async () => ({ ok: true }), release: async () => undefined,
    // (as the app: the conversation the running program now writes, or the one it resumed. A copy left open from pairing is replaced)
    getLive: (id) => (app[d].open && !extra.has(d) && (app[d].resumed === id || path.basename(app[d].file ?? '', '.jsonl') === id) ? true : undefined),
  }));
  const resume = async (d: string, from: string): Promise<void> => { await gate(d).open(path.basename(from, '.jsonl'), async () => { await launch(d, from); return true as const; }); };
  /** A resume the WINDOW asks for passes the app's start gate first (ipc-handlers.ts); the Mesh's own starts are gated inside it. */
  const asked = async (d: string, from: string): Promise<void> => {
    await as(d, () => dev[d].svc.catchUpBeforeStart(CHAT));
    if (await dev[d].svc.mustContinue(CHAT) || await dev[d].svc.runsElsewhere(CHAT)) return;
    await resume(d, from);
  };
  const launch = async (d: string, from: string): Promise<void> => {
    // (a copy left open from pairing asks before it takes anything: it is not the chat's program)
    // (nor one that would not end and that the chat was since taken past by a computer that could not reach it: nothing can stop it)
    passed.delete(d); if (!online(d)) for (const x of live()) if (x !== d) passed.add(x);
    const other = live().find((x) => x !== d && online(x) && app[x].open && !(extra.has(x) && held(x)) && !(passed.has(x) && app[x].wasStuck));
    if (other && online(d)) breaks('started-before-old-exited', `${d} starts the chat while ${other} still runs it`);
    if (exited && exited.d !== d) { const has = new Set(given(d, from)); const miss = exited.marks.filter((m) => !has.has(m)); if (miss.length && !cut) breaks('final-line-not-handed', `${d} starts without ${miss.join('')} that ${exited.d} had written`); }
    // Claude Code writes a fresh file that starts as a copy of the resumed one; the built-in assistant goes on writing the one it read
    const fresh = native ? from : path.join(path.dirname(from), `${randomUUID()}.jsonl`); const sid = path.basename(fresh, '.jsonl');
    if (!native) fs.writeFileSync(fresh, Buffer.concat([fs.readFileSync(from), cc.title(), ...['mode', 'permission-mode'].map((t) => nl({ type: t, sessionId: sid }))]));
    app[d].from = from; Object.assign(app[d], { file: fresh, resumed: path.basename(from, '.jsonl'), open: true, replying: false, tab: 'run', wants: true, wasStuck: false }); extra.delete(d);
    trace?.(`    ${d} resumes ${path.basename(from).slice(0, 6)} [${given(d, from).join('')}] into ${path.basename(fresh).slice(0, 6)}; files: ${chatFiles(d).map((f) => `${path.basename(f).slice(0, 6)}=${marksOf(fs.readFileSync(f, 'utf8')).join('')}`).join(' ')}`);
    W.clock.jump(1_000);   // (starting the program takes a moment: without it the file's takeover and its session start share one instant on this clock)
    // said AS that device, as its own app says it: the mesh only follows the new file for a chat open on the device it is told on.
    // WHY late: a real program says it has started 0.4-5 s after it was started, and the app goes on meanwhile.
    const program = app[d].program = ++programs; const run = runOf(d);
    const report = async (): Promise<void> => {
      if (app[d].report !== report) return;
      app[d].report = null;
      if (!app[d].open || app[d].program !== program || runOf(d) !== run || dead.has(d)) return;
      if (native) await as(d, () => dev[d].svc.sessionAppeared(CHAT));
      else as(d, () => notifyTranscriptStart({ desktopId: `app-${d}`, claudeId: sid, file: fresh, startedOn: from }));
      await as(d, () => dev[d].svc.chatFeedPoke());
    };
    app[d].report = report;
    W.clock.setTimeout(() => { void report().catch(() => undefined /* benign: the device was stopped meanwhile */); }, 400 + ((seq.seed * 7919 + program * 104_729) % 4_600));
    await as(d, () => dev[d].svc.chatFeedPoke());
  };
  let unslow: (() => void) | null = null;
  /** A program that dies before it has said it started has written nothing of its own: the record stays the one it was resumed from. */
  const unborn = (d: string, from: string | undefined): void => {
    const a = app[d]; if (!a.report) return;
    a.report = null; if (a.file && from && a.file !== from) { fs.rmSync(a.file, { force: true }); a.file = from; }
  };
  const drop = (d: string): void => { app[d].fault = null; dev[d].carrier.setOnline(false); cut = true; };
  const asleep = new Set<() => void>();
  const vsleep = (ms: number): Promise<void> => new Promise((r) => { asleep.add(r); W.clock.setTimeout(() => { asleep.delete(r); r(); }, ms); });
  /** A line the program writes on its way out: a last finished reply. */
  const lastWords = async (d: string, file: string): Promise<void> => {
    const num = ++n; const r = note(d, 'r', num); lateMarks.add(r); note(d, 'p', num); lateMarks.add(`«p${num}»`);
    await app[d].report?.();
    const sid = path.basename(file, '.jsonl');
    if (native) { for (const e of [event('user-message', { text: `«p${num}» please` }), event('assistant-text', { text: r }), event('turn-complete', { model: 'synthetic-model-1' })]) await store(d).append(folder[d], e); return; }
    fs.appendFileSync(file, Buffer.concat([cc.user(`«p${num}» please`, { sessionId: sid, cwd: folder[d] }), nl({ type: 'assistant', uuid: randomUUID(), sessionId: sid, message: { id: `m-r${num}`, role: 'assistant', model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: r }] } }), cc.turnDuration()]));
  };
  /** The window's copy on `d` is closed: it is no longer the one left open from pairing. */
  const shut = (d: string): void => { why(`${d} window closed`); Object.assign(app[d], { open: false, replying: false, tab: null, wants: false }); extra.delete(d); };
  /** The program of `d`'s tab is ended because the chat moved: the tab is there with nothing in it until it shows the chat where it went. */
  const why = (what: string): void => { tabHistory.push(`  ${W.clock.now()} ${what} ${new Error().stack!.split('\n').slice(2, 5).map((l) => l.trim().replace(/\(.*\//, '(')).join(' < ')}`); };
  const emptied = (d: string): void => { why(`${d} program ended (tab ${app[d].tab}, extra ${extra.has(d)})`); Object.assign(app[d], { open: false, replying: false, tab: app[d].tab === 'watch' ? 'watch' : null }); extra.delete(d); };
  const end = (): void => { const d = who.getStore(); if (d && app[d]) shut(d); };
  /** The record a program on `d` resumes. A built-in chat with none under this folder is started EMPTY under the same id, as the app does, and the history promise then says what it cost. */
  const record = async (d: string, id: string): Promise<string | undefined> => {
    const found = chatFiles(d).find((x) => path.basename(x) === `${id}.jsonl`);
    if (found || !native) return found;
    await store(d).create(header(d));
    return path.join(recordDir(d), `${id}.jsonl`);
  };
  const header = (d: string) => ({ v: 1 as const, sessionId: SESSION, cwd: folder[d], createdAt: 1, harnessId: 'assistant', binding: { providerId: 'p', modelId: 'synthetic-model-1' } });
  /** At the moment a chat is handed over: the copy named holds everything the ended program wrote, and the receiver already has that copy. */
  const realHandOver = HostChange.prototype.handOver;
  HostChange.prototype.handOver = async function (chat, to, fin, mode) {
    const from = who.getStore(); const target = names.find((x) => dev[x] && idOf(x) === to);
    if (from && exited?.d === from) { const had = new Set(marksOf(await textOf(from, fin.v, fin.lines))); const miss = exited.marks.filter((m) => !had.has(m)); if (miss.length) breaks('final-line-not-handed', `${from} hands the chat over without ${miss.join('')}, which its program had written`); }
    if (target && !(await as(target, () => (dev[target].svc as unknown as { hostChange: HostChange }).hostChange.holds(chat, fin)))) breaks('handed-before-it-arrived', `${from} hands the chat to ${target}, which does not have it yet`);
    if (from) handed.add(from);
    return realHandOver.call(this, chat, to, fin, mode);
  };
  bindMoveHost({
    hasSession: (chat) => chat === CHAT && !!here()?.open, replyRunning: () => !!here()?.replying, messageWaiting: () => !!here()?.waiting, providerOf: () => (native ? 'p' : null),
    nativeBinding: async (model: string, provider: string) => ({ providerId: provider, modelId: model }),
    canStart: async () => {
      // (only once that device holds the chat: the get-ready ask before it also lands here, while a reply may still be writing, and no program answers a second message then)
      const h = names.find((x) => app[x].fault === 'answers-first' && app[x].open && dev[x].svc.sendHeld(CHAT) !== null);
      if (h) { app[h].fault = null; await lastWords(h, app[h].file!); await as(h, () => dev[h].svc.chatFeedPoke()); }
      return here()?.fault === 'refuse' ? 'project-missing' : here()?.fault === 'no-model' ? 'model-missing' : null;
    },
    endSession: async () => {
      const d = who.getStore()!; const a = app[d]; const file = a?.file;
      // 'old-stuck' goes on failing until everyone is back (that clears the fault)
      if (a?.fault === 'old-wont-end') { a.fault = null; throw new Error('the session would not end'); }
      // (ended later by the app's own retries, its tab stays with "moved, Open chat" and is not turned into the watched view by itself)
      if (a?.fault === 'old-stuck') { a.wasStuck = true; throw new Error('the session would not end'); }
      const fault = a?.fault;
      if (fault === 'slow-exit') { a.fault = null; a.closing = true; await vsleep(20_000 + 50_000 * (n % 2)); if (a.open && file) { await lastWords(d, file); await dev[d].svc.chatFeedPoke(); } a.closing = false; }
      // the last words are written at once, and the chat's lines travel slowly from here on (the messages about the move do not)
      if (fault === 'slow-lines' && file) { a.fault = null; unslow = slowStore(d, 5_000); await lastWords(d, file); await dev[d].svc.chatFeedPoke(); }
      if (fault === 'slow-news') { a.fault = null; unslow = slowStore(d, 12_000 + 10_000 * (n % 2)); }
      // (a copy left open from pairing is not the chat's program: what it holds is that device's own version)
      // (nor is a program that would not end when told: what it holds is a side copy)
      const spare = extra.has(d) || !!a?.wasStuck;
      emptied(d);
      // WHY the owner too: a computer the chat was already taken from (and that takes no message) hands nothing over when its program closes. What it wrote must still be kept in a copy ('reply-lost' below).
      if (file && !spare && !(held(d) && (await hostOf(d)) !== d)) exited = { d, marks: given(d, file) };
      // (a program ended before it said it started has started nothing that could write after it)
      if (fault === 'late-write' && file && !a.report) { a.fault = null; W.clock.setTimeout(() => { if (app[d].open) return; /* WHY: the chat left and came back within these 3 s, which no person can do */ const from = written.length; void lastWords(d, file).then(() => dev[d].svc.chatFeedPoke()); for (const m of written.slice(from)) afterExit.add(m.id); }, 3_000); }
      if (fault === 'old-drops') drop(d);
      return { windowId: 1, sessionId: native ? SESSION : `app-${d}` };
    },
    startSession: async (a) => {
      const d = who.getStore()!; if (app[d].fault === 'start' || app[d].fault === 'refuse' || app[d].fault === 'no-model') return false;
      const slow = app[d].fault === 'slow-start'; if (slow) app[d].fault = null;
      if (app[d].fault === 'new-drops') drop(d);
      const f = await record(d, a.sessionId); if (!f) return false;
      // (the app has the session from the moment it starts the program, so a slow one can already be ended)
      await resume(d, f); if (slow) await vsleep(40_000); return true;
    },
  });
  bindMeshHost({ sessionIdForChat: (c: string) => (c === CHAT && here()?.open ? `app-${who.getStore()}` : null), chatIdForSession: (s: string) => (s.startsWith('app-') ? CHAT : null), instanceOf: () => (here()?.open ? `program-${here()!.program ?? 0}` : null),
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => end() } as never);

  // the watching side of each device's app: a tab of the chat as it runs elsewhere (a built-in chat keeps its id there)
  const tabId = (d: string): string => (native ? SESSION : `app-${d}`);
  bindMeshWatcher({
    show: async (proxy: { hostDevice: string; close(): void }) => {
      const d = who.getStore()!; const on = names.find((x) => idOf(x) === proxy.hostDevice);
      proxy.close();
      if (!on || !online(on) || !online(d)) return { ok: false, reason: 'host-offline' };
      if (!app[on].open) return { ok: false, reason: 'gone' };
      if (app[d].tab === 'watch') return { ok: false, reason: 'id-clash' };
      app[d].tab = 'watch';
      return { ok: true, sessionId: tabId(on) };
    },
    close: () => undefined,
  } as never);
  setActiveMeshUi({ openChat: (...a: Parameters<MeshDevicesUi['openChat']>) => new MeshDevicesUi(dev[who.getStore()!].svc).openChat(...a) } as never);
  /** The window of the computer that runs a chat, after its own "Move to": the real steps, with this stand-in's tabs. */
  const follow = async (by: string): Promise<void> => {
    const old = tabId(by); let opened: string | undefined;
    await drive(by, `the window of ${by} follows its move`, () => followMove({
      moveChat: async () => ({ ok: true as const, chatId: CHAT }), oldSessionId: old, gapMs: 1, tries: 3,
      openChat: async (c) => { const r = await new MeshDevicesUi(dev[by].svc).openChat(c); if (r.ok) opened = r.sessionId; return r; },
      destroyOld: () => { why(`${by} old tab destroyed (opened ${opened === old ? 'the same' : opened})`); if (opened === old) app[by].tab = null;
        // the window ends the program it replaces: a copy left open from pairing has nobody else to end it (its chat named no computer, so nothing was handed over)
        else if (extra.has(by) && held(by)) emptied(by); }, shown: () => false, onMoveFailed: () => undefined,
      onOpenFailed: () => undefined, onDone: () => undefined,
    }, { chatId: CHAT }));
  };
  const boot = async (d: string): Promise<void> => {
    const clock = { now: () => W.clock.now() + skew(d), setTimeout: (fn: () => void, ms: number) => W.clock.setTimeout(fn, ms) };
    dev[d] = await as(d, () => W.boot(d, seq.skew ? { clock } : {}));
    folder[d] = path.join(W.dirs[d], 'home', `work-${d}`, 'project'); fs.mkdirSync(folder[d], { recursive: true });
    // what the app's project registry does: any device's folder for the project means this device's own
    vi.spyOn(dev[d].svc.projectOwner, 'localProjectFolder').mockImplementation(async (r) => (r && Object.values(folder).includes(r) ? folder[d] : r));
    (dev[d].svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => live().filter((x) => x !== d && online(x)).map(idOf);
  };
  const pair = async (host: string, joiner: string): Promise<void> => {
    const { room, code } = as(host, () => dev[host].svc.openPairing());
    let toHost: Buffer[] = [as(joiner, () => dev[joiner].svc.joinStart({ room: Buffer.from(room, 'hex'), code }))];
    let decided = false;
    for (let i = 0; i < 20 && toHost.length; i++) {
      const toJoiner: Buffer[] = [];
      for (const m of toHost) toJoiner.push(...await as(host, () => dev[host].svc.hostPairingMessage('c', m)));
      toHost = [];
      for (const m of toJoiner) toHost.push(...(await as(joiner, () => dev[joiner].svc.joinMessage(m))).out);
      const p = dev[host].svc.pairingPrompt();
      if (p && !decided) { decided = true; for (const m of await as(host, () => dev[host].svc.hostPairingDecide(p.conn, true))) toHost.push(...(await as(joiner, () => dev[joiner].svc.joinMessage(m))).out); }
      toHost.push(...(await as(joiner, async () => dev[joiner].svc.joinDecide(true))));
    }
  };
  /** Start `fn` as device `d` and move the clock until it answers. A throw fails the run, unless it is one of `named` or an app was killed. */
  const drive = async <T>(d: string, what: string, fn: () => Promise<T>, named?: RegExp): Promise<T | Error> => {
    let done = false; let out: T | Error | undefined;
    void as(d, fn).then((r) => { out = r; }, (e: Error) => { out = e; }).finally(() => { done = true; });
    try { await W.until(() => done || dead.has(d), what, 900_000, 500); } catch { throw new Broken('hung', `${what} never answered`); }
    if (done && out instanceof Error && !dead.size && !named?.test(out.message)) throw new Broken('threw', `${what}: ${out.stack?.split('\n').slice(0, 4).join(' | ')}`);
    return done ? (out as T | Error) : new Error('the app was killed');
  };
  /** "Something went wrong" with no cause, while nothing is wrong: something threw inside and was swallowed. */
  const unnamed = (what: string, reason: string | undefined, fault?: string | null): void => {
    if (reason === 'error' && !fault && !dead.size && !lagged.size && live().every(online) && !live().some((x) => app[x].fault)) breaksNow('unnamed-error', `${what} answers "something went wrong" with everyone online`);
  };
  /** What the app asks before it sends: is this chat held there (being moved away)? A held message is refused and stays in the box, so it was never sent. */
  const held = (d: string): boolean => as(d, () => dev[d].svc.sendHeld(CHAT)) !== null;   // '' is a refusal too
  const append = async (d: string, lines: Line[]): Promise<void> => { await write(d, lines); await as(d, () => dev[d].svc.chatFeedPoke()); };
  const lagged = new Set<string>();
  /** Devices whose copy stayed open from before pairing, though the chat ended up on another. */
  const extra = new Set<string>();
  const passed = new Set<string>();
  const lag = (d: string, ms: number): void => {
    const c = dev[d].carrier; let through = false; let k = 0;
    if (ms === 0) { c.passFilter = null; return; }
    lagged.add(d);
    // (held back and sent again later on the virtual clock, each by its own amount, so they also arrive out of order)
    c.passFilter = (g, to, frame) => { if (through) return 'deliver'; W.clock.setTimeout(() => { through = true; try { c.pass(g, to, frame); } finally { through = false; } }, (ms * (1 + (k++ % 3))) / 3); return 'drop'; };
  };
  /** What `d` stores for the others is slow to land; what is said about a move goes at once. Returns the undo.
   *  (Kept under the 8 s a device waits for what it was told of.) */
  const slowStore = (d: string, ms: number): (() => void) => {
    const c = dev[d].carrier; const real = c.hold;
    const landed = vsleep(ms);   // (one pause for all of it, not one per frame: the queue behind it follows at once)
    c.hold = async function (this: typeof c, ...a: Parameters<typeof real>) { await landed; return real.apply(this, a); };
    return () => { c.hold = real; };
  };
  /** `d` types into the copy it had from before pairing, which lacks lines of the main chat (possible once nobody holds the chat): that goes to its own version. */
  const onItsOwnCopy = (d: string): boolean => { if (!extra.has(d) || !app[d].file) return false; const has = new Set(given(d, app[d].file!)); return [...inMain].some((m) => !has.has(m)); };
  const sidOf = (d: string): string => path.basename(app[d].file!, '.jsonl');
  const prompt = (d: string, id: string): Line => (native ? event('user-message', { text: `${id} please` }) : cc.user(`${id} please`, { sessionId: sidOf(d), cwd: folder[d] }));
  const ccAnswer = (d: string, id: string, stop: string | null, extra: object[] = []): Buffer => nl({ type: 'assistant', uuid: randomUUID(), sessionId: sidOf(d), message: { id: `m-${id.replace(/[«»]/g, '')}`, role: 'assistant', model: 'synthetic-model-1', stop_reason: stop, content: [{ type: 'text', text: id }, ...extra] } });
  /** A reply: finished ('end_turn'), still being written (null), or asking for a tool. A built-in chat's finished turn also writes its end. */
  const answer = (d: string, id: string, stop: string | null, extra: object[] = []): Line[] => {
    if (!native) return [ccAnswer(d, id, stop, extra), ...(stop === 'end_turn' ? [cc.turnDuration()] : [])];
    const calls = (extra as Array<{ id: string; name: string }>).map((t) => event('tool-use', { toolUseId: t.id, toolName: t.name, toolInput: {} }));
    return [event('assistant-text', { text: id }), ...calls, ...(stop === 'end_turn' ? [event('turn-complete', { model: 'synthetic-model-1' })] : [])];
  };
  const stopped = (): Line => (native ? event('user-interrupt', {}) : cc.interrupt());
  const toolResult = (d: string, num: number): Line => (native ? event('tool-result', { toolUseId: `tool${num}`, toolName: 'Bash', toolResult: 'ok' })
    : nl({ type: 'user', uuid: randomUUID(), sessionId: sidOf(d), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool${num}`, content: 'ok' }] } }));
  const pending: Record<string, number> = {};   // device -> the number of the reply being written there

  let wasOff = false;   // a device that was off waits longer between tries to reconnect, so the next quiet pause is longer
  const settle = async (): Promise<boolean> => {
    // the line is good again (what was already held back still arrives, late)
    const late = lagged.size > 0; for (const d of lagged) if (live().includes(d)) dev[d].carrier.passFilter = null; lagged.clear();
    if (live().some((d) => !online(d))) { wasOff = true; await W.elapse(3_000, 1_000); return false; }
    if (wasOff || late) await W.elapse(30_000, 10_000);
    wasOff = false;
    // wait until every device shows the same main chat (if they never do, `check` says so by name), then long enough for what follows from that
    await W.until(async () => new Set(await Promise.all(live().map(mainOf))).size <= 1, 'the devices agree', 300_000, 2_000).catch(() => undefined);
    await W.elapse(6_000, 3_000);
    // (a slow program is waited for: nothing is judged while one is still on its way out)
    if (live().some((d) => app[d].closing)) await W.until(() => !live().some((d) => app[d].closing), 'the slow program exits', 300_000, 2_000);
    return true;
  };
  const check = async (quietNow: boolean): Promise<void> => {
    const mains: string[] = []; const lists: string[] = [];
    for (const d of live()) {
      const { rows, host, copies } = await view(d);
      if (!quietNow && rows === 0) continue;
      if (rows !== 1) breaksNow('rows', `${d} lists the chat ${rows} times`);
      for (const c of copies) c.marks.forEach((m, i) => {
        if (i && order(c.marks[i - 1]) >= order(m)) breaksNow(c.marks.indexOf(m) !== i ? 'doubled' : 'out-of-order', `${d} ${c.main ? 'main' : 'second'} copy: ${c.marks.join('')}`);
      });
      for (const c of copies) for (const m of c.marks) (seenBy[m] ??= new Set()).add(d);
      // (a device can have shown that host since before the press: only one connected to the presser can have heard of it)
      if (claim && host === claim.on && online(d) && online(claim.on)) claim.aware.add(d);
      if (!quietNow) continue;
      const main = new Set(copies.find((c) => c.main)?.marks ?? []); const all = new Set(copies.flatMap((c) => c.marks));
      mains.push([...main].join('')); lists.push(copies.map((c) => c.marks.join('')).sort().join(' / '));
      const shown = `${d} main=${[...main].join('')} others=${copies.filter((c) => !c.main).map((c) => c.marks.join('')).join('|')}`;
      for (const m of written) if (!exempt.has(m.id) && !all.has(m.id)) breaksNow(lateMarks.has(m.id) ? 'late-write-lost' : m.id[1] === 'p' ? 'message-lost' : 'reply-lost', `${m.id} (written on ${m.on}) is on no screen of ${shown}`);
      // (a reply with no "turn took" line after it cannot be told from one still being written: once a device is cut off it may move to the second version, never out of sight)
      for (const m of inMain) if (!main.has(m) && !((cut || everCut) && unclosed.has(m))) breaksNow('left-main', `${m} was in the main chat and is no longer: ${shown}`);
      if (!cut) for (const m of written.slice(judgedFrom)) if (!main.has(m.id) && !afterExit.has(m.id)) breaksNow(lateMarks.has(m.id) ? 'closing-lines-left-behind' : 'not-in-main', `${m.id}, nothing was ever cut off, yet: ${shown}`);
      // (a program started before the chat went elsewhere and came back does not know the turns written there)
      if (app[d].open && host === d && app[d].file && !(extra.has(d) && held(d)) && !(app[d].wasStuck && held(d))) { const has = new Set(given(d, app[d].file!)); const miss = [...main].filter((m) => !has.has(m)); if (miss.length) breaksNow('runs-an-old-copy', `${d} runs the chat from a file without ${miss.join('')}: ${shown}`); }
      // (a session that WILL not end cannot be helped: what is promised then is that nothing is taken and it takes no new messages)
      if (app[d].open && host && host !== d && app[d].fault === 'old-stuck' && !held(d)) breaksNow('stuck-session-takes-messages', `${d} cannot end its old session and still lets messages into it`);
      if (app[d].open && host && host !== d && app[d].fault !== 'old-stuck' && !(extra.has(d) && held(d))) breaksNow('runs-what-it-does-not-own', `${d} runs the chat, its list says ${host} owns it`);
      if (claim && live().includes(claim.on) && host !== claim.on) breaksNow('continue-beaten', `"Continue here" on ${claim.on} was undone: ${d} shows ${host ?? 'nobody'}`);
    }
    if (!quietNow) return;
    if (new Set(mains).size > 1) breaksNow('disagree', `the main chat differs between devices: ${mains.join(' / ')}`);
    // once everyone has heard everything, every device lists the same versions
    if (live().every(online) && new Set(lists).size > 1) breaksNow('lists-differ', `the versions differ between devices: ${lists.join('  |  ')}`);
    for (const m of marksOf(mains[0] ?? '')) inMain.add(m);
    // (the app keeps asking a computer it could not reach, with pauses: waited for before judging)
    const bare = (): string[] => live().filter((d) => app[d].wants && !app[d].tab && !app[d].wasStuck && online(d) && !extra.has(d));
    const host = live().length ? await hostOf(live()[0]) : null;
    if (host && live().includes(host) && online(host) && app[host].open && bare().length) await W.until(() => bare().length === 0, 'the tabs show the chat again', 130_000, 2_000).catch(() => undefined);
    if (host && live().includes(host) && online(host) && app[host].open) for (const d of bare()) {
      traffic.push('', 'what each tab was after each step:', ...tabHistory, '', 'the app said:', ...W.logs.slice(-300));
      breaksNow('tab-lost', `${d} had the chat open and now shows nothing (the chat runs on ${host})`);
    }
    // WHY a cut is forgiven only until everyone is back and agrees: from here on the promises are whole again (what went to a second version meanwhile stays one)
    if (cut && live().every(online) && !lagged.size && !dead.size && new Set(mains).size === 1) { rivals = false; cut = false; everCut = true; judgedFrom = written.length; for (const m of [...inMain]) if (!mains[0].includes(m)) inMain.delete(m); }
    const open = live().filter((d) => app[d].open && app[d].fault !== 'old-stuck' && !(extra.has(d) && held(d)));
    if (open.length > 1) breaksNow('two-running', `${open.join(' and ')} both run the chat`);
  };
  const breaksNow = (kind: string, detail: string): void => { throw new Broken(kind, detail); };

  const show = async (): Promise<void> => {
    for (const d of live()) { const v = await view(d); trace?.(`    ${d}${online(d) ? '' : ' (off)'}${app[d].open ? ' (open)' : ''}: host=${v.host ?? '-'} ${v.copies.map((c) => `${c.main ? 'main' : 'other'}<${c.id}>:${c.marks.join('')}`).join(' ')}`); }
  };
  const note = (d: string, kind: 'p' | 'r', num: number): string => { const id = `«${kind}${num}»`; written.push({ id, on: d }); return id; };
  /** What the last move or "Continue here" told the person, checked once the world is quiet. */
  let told: { what: string; on: string; ok: boolean; wasOpen: boolean; owner: string | null; run: string; /** the refusal says the chat went there all the same (it would not start, or is still arriving) */ went?: boolean } | null = null;
  const honest = async (): Promise<void> => {
    // (an app killed AFTER it answered runs nothing when it comes back: that says nothing about the answer)
    if (!told || live().some((d) => !online(d)) || removed.has(told.on) || dead.has(told.on) || runOf(told.on) !== told.run) return;
    const runs = app[told.on].open;
    if (told.ok && !runs) breaksNow('dishonest', `${told.what} said it worked, but ${told.on} does not run the chat`);
    if (!told.ok && runs && !told.wasOpen) breaksNow('dishonest', `${told.what} was refused, but ${told.on} runs the chat`);
    const owner = await hostOf(told.on);
    if (!told.ok && told.owner && owner !== told.owner && !(told.went && owner === told.on)) breaksNow('refused-but-owner-changed', `${told.what} was refused, but the owner changed from ${told.owner} to ${owner ?? 'nobody'}`);
  };
  /** `d` is gone: what no other device's screen ever showed went with it. */
  const gone = (d: string): void => { if (claim?.on === d) claim = null; for (const m of written) if (![...(seenBy[m.id] ?? [])].some((x) => x !== d) && m.on === d) exempt.add(m.id); };
  /** A device whose app was killed during the step is started again from its disk. */
  const revive = async (): Promise<void> => {
    for (const d of [...dead]) {
      // (the old object is stopped while its writes are still dropped)
      await W.stop(d).catch(() => undefined /* benign: a killed service */); dead.delete(d);
      // (a killed app's locks end with its process; here the process is this one)
      for (const f of fs.readdirSync(W.dirs[d], { recursive: true, encoding: 'utf8' })) if (path.basename(f) === 'LOCK.db') dropLockAsIfProcessDied(path.join(W.dirs[d], path.dirname(f)));
      shut(d); runs[d] = (runs[d] ?? 0) + 1; await boot(d); wasOff = true;
    }
  };
  /** A removed device goes on with its own chat as if it had no Mesh: at once, after a restart, and (`leave`) after leaving. */
  const outOfMesh = async (d: string, leave: boolean): Promise<void> => {
    const free = async (when: string): Promise<void> => {
      if (held(d)) breaksNow('out-but-gated', `${d}, ${when}, takes no message`);
      if ((await as(d, () => dev[d].svc.mustContinue(CHAT))) || (await as(d, () => dev[d].svc.runsElsewhere(CHAT)))) breaksNow('out-but-gated', `${d}, ${when}, may not start its own chat`);
    };
    // WHY restarted first: a killed app learns nothing. Its writes are dropped, and on Windows saving the removal then fails for good. The kill can also land while we wait.
    do {
      await revive(); dev[d].carrier.setOnline(true);
      try { await W.until(() => dead.has(d) || dev[d].svc.removedHere(), `${d} learns it was removed`, 300_000, 1_000); } catch { throw new Broken('hung', `${d} never learned it was removed`); }
    } while (dead.has(d));
    await W.quiet(); await free('removed');
    if (leave) { await drive(d, `${d} leaves`, () => dev[d].svc.forgetRemovedSet()); await W.quiet(); await free('having left'); }
    await W.stop(d); runs[d] = (runs[d] ?? 0) + 1; await boot(d); await W.elapse(3_000, 1_000); await free('restarted');
  };
  let lastPress: { ok?: boolean; failure?: { reason: string } } | Error | null = null;
  /** Refusals of "Continue here" that name something the person can wait for. */
  const WAITS = ['chat-unreachable', 'reply-running', 'message-waiting', 'chat-checking', 'no-answer', 'chat-arriving', 'chat-moved-first', 'chat-too-big'];
  /** The window's half of a move: the tab that asked ends its own copy (MoveChat.tsx). The device that runs the chat has its copy ended by the service, so that one is left to it. */
  const windowCloses = (by: string, owner: string | null): void => { if (owner !== by && app[by].open) shut(by); };
  /** What the asking window does after "moved": only the computer that ran the chat has a copy of its own to replace. */
  const moved = async (by: string, owner: string | null): Promise<void> => { if (owner === by || (owner === null && app[by].wants)) await follow(by); else windowCloses(by, owner); };
  // (every press of a button has an id of its own, as the screen gives it)
  let presses = 0; const newPress = (): string => `press-${++presses}`;
  /** 'old': each device's folders as they were after the first turn. */
  const copies: Record<string, string> = {};
  const step = async (s: Step, offered = false): Promise<void> => {
    const at = (i: number): string => (i < 0 ? live().find((x) => app[x].open && !(extra.has(x) && held(x))) ?? live()[0] : live()[i % live().length]);
    if (s.k === 'move') {
      const by = at(s.by); const to = at(s.to);
      if (by === to) return;
      const holder = live().find((x) => app[x].open && !(extra.has(x) && held(x)));
      if (s.fault && s.fault !== 'mute-target' && s.fault !== 'mute-old') { const on = s.fault.startsWith('old-') || s.fault === 'slow-exit' || s.fault === 'late-write' || s.fault === 'answers-first' || s.fault === 'slow-lines' || s.fault === 'slow-news' ? holder : to; if (on) app[on].fault = s.fault; }
      const wasOpen = app[to].open; const owner = await hostOf(by);
      const waited = !!holder && !!app[holder].waiting;
      const muted = s.fault === 'mute-target' ? to : s.fault === 'mute-old' ? holder : undefined;
      if (muted) dev[muted].carrier.passFilter = () => 'drop';
      handed.clear();
      const r = await drive(by, `move to ${to}`, () => dev[by].svc.moveChatTo(idOf(to), CHAT, false, undefined, { press: newPress() }));
      for (const x of live()) if (app[x].fault !== 'old-stuck') app[x].fault = null;
      // (a network lost in the middle of a move can leave the asker without an answer to give: "no answer" then claims nothing either way)
      if (muted) dev[muted].carrier.passFilter = null;
      unslow?.(); unslow = null;
      const ok = !(r instanceof Error) && (r as { ok?: boolean }).ok === true;
      // a device that said it cannot run the chat is never given it
      if ((s.fault === 'refuse' || s.fault === 'no-model') && holder && holder !== to && owner === holder && (await hostOf(by)) === to) breaksNow('given-to-one-that-cannot-run-it', `${to} was given the chat though it lacks what the chat needs`);
      if (ok && s.fault === 'slow-start' && holder === by && holder !== to && !app[to].open) breaksNow('said-moved-before-it-ran', `the move to ${to} said it worked while the program there had not come up`);
      if (ok) await moved(by, owner);
      // (where the start failed, the tab is the red box with Try again / Send back, which this stand-in does not draw)
      if (!(r instanceof Error) && (r as { reason?: string }).reason === 'cannot-start' && !app[to].open) app[to].wants = false;
      // (a holder that is switched off cannot be asked: its chat may be moved, and its waiting message is kept there as "not sent": move-follow.test.ts)
      if (ok && holder && holder !== to && online(holder) && waited && app[holder].waiting) breaksNow('moved-with-a-message-waiting', `${to} took the chat while a message was still waiting on ${holder}`);
      // a hand-over made by a device that knew of the last "Continue here" replaces it
      // (a move that could not start there has still handed the chat over: the new device keeps it)
      // (the device that gave it may not be the first found running it: an offline one can still hold an old session)
      const gave = !!claim && !!owner && online(owner) && claim.aware.has(owner);
      // (a move to a device whose own old program will not end hands the chat over and then answers "error": the person's later press all the same)
      // (the old device wrote the hand-over and then died, or its answer was lost: the asker hears "no answer", and it was still the person's later press)
      const lost = !!holder && handed.has(holder) && (dead.has(holder) || (r as { reason?: string }).reason === 'no-answer');
      if ((ok || lost || (r as { reason?: string }).reason === 'cannot-start' || app[to].fault === 'old-stuck') && claim && (!holder || claim.aware.has(holder) || gave)) claim = null;
      if (!(r instanceof Error) && !ok) unnamed(`the move to ${to} asked on ${by}`, (r as { reason?: string }).reason, s.fault);
      const unanswered = !!muted && !(r instanceof Error) && (r as { reason?: string }).reason === 'no-answer';
      told = dead.size || unanswered || (r instanceof Error) ? null : { what: `the move to ${to} asked on ${by}`, on: to, ok, wasOpen, owner, run: runOf(to), went: ['cannot-start', 'chat-arriving'].includes((r as { reason?: string }).reason ?? '') || app[to].fault === 'old-stuck' };
      trace?.(`    -> ${r instanceof Error ? r.message : JSON.stringify(r)}`);
      return;
    }
    if (s.k === 'both') {
      const holder = live().find((x) => app[x].open && !(extra.has(x) && held(x))); const to = at(s.to); const d2 = at(s.d);
      if (!holder || holder === to || holder === d2 || (await hostOf(holder)) !== holder || ![holder, to, d2].every(online)) return;
      const [r, c] = await Promise.all([
        drive(holder, `move to ${to}`, () => dev[holder].svc.moveChatTo(idOf(to), CHAT, false, undefined, { press: newPress() })),
        drive(d2, `Continue here on ${d2}`, async () => {
          const res = await new MeshDevicesUi(dev[d2].svc).continueHere({ chatId: CHAT });
          if (res.ok && !res.started) { const f = await record(d2, res.sessionId); if (f) await asked(d2, f); }
          return res;
        }),
      ]);
      trace?.(`    -> ${r instanceof Error ? r.message : JSON.stringify(r)} | ${c instanceof Error ? c.message : JSON.stringify(c).slice(0, 80)}`);
      tabHistory.push(`  move by ${holder}: ${JSON.stringify(r)} | continue on ${d2}: ${JSON.stringify(c).slice(0, 80)}`);
      if (!(r instanceof Error) && (r as { ok?: boolean }).ok) await follow(holder);
      claim = null; told = null;   // (either press may be the last: what is promised is one program, nothing lost, and a tab on each)
      return;
    }
    const d = at(s.d);
    // a step that writes goes to a device that has the chat open (the one asked for, if it does)
    const writer = app[d]?.open ? d : live().find((x) => app[x].open && !(extra.has(x) && held(x)));
    switch (s.k) {
      case 'say': case 'unanswered': case 'stopped': case 'begin': case 'tool': {
        if (!writer || app[writer].replying || held(writer)) return;
        app[writer].waiting = false;
        const num = ++n; const p = note(writer, 'p', num);
        const side = onItsOwnCopy(writer); if (side) afterExit.add(p);
        if (s.k === 'say') { const r = note(writer, 'r', num); if (side) afterExit.add(r); const bare = (seq.seed + num * 37) % 149 === 0; if (bare) unclosed.add(r).add(p); const reply = answer(writer, r, 'end_turn'); return append(writer, [prompt(writer, p), ...(bare && !native ? reply.slice(0, 1) : bare ? reply.slice(0, -1) : reply)]); }
        if (s.k === 'unanswered') return append(writer, [prompt(writer, p)]);
        if (s.k === 'stopped') return append(writer, [prompt(writer, p), ...answer(writer, `half${num}`, null), stopped()]);
        app[writer].replying = true; pending[writer] = num;
        if (s.k === 'begin') return append(writer, [prompt(writer, p), ...answer(writer, `half${num}`, null)]);
        const tool = { type: 'tool_use', id: `tool${num}`, name: 'Bash', input: {} };
        return append(writer, [prompt(writer, p), ...answer(writer, `looking${num}`, 'tool_use', [tool])]);
      }
      // (a program that would not end has a tab that takes no message)
      case 'queue': if (writer && !app[writer].wasStuck) app[writer].waiting = true; return;
      case 'die': {
        if (!writer || held(writer) || extra.has(writer) || app[writer].wasStuck || app[writer].closing) return;
        unborn(writer, app[writer].from); const file = app[writer].file!; Object.assign(app[writer], { open: false, replying: false });
        await as(writer, () => dev[writer].svc.chatFeedPoke());
        if (s.settle) await W.elapse(10_000, 1_000);
        // (unless the chat was taken elsewhere while it was down: the app does not start it then)
        if (!app[writer].open && app[writer].tab === 'run' && (await hostOf(writer)) === writer) return asked(writer, file);
        return;
      }
      case 'finish': {
        const x = app[d]?.replying ? d : live().find((y) => app[y].replying);
        if (!x) return;
        const num = pending[x]; app[x].replying = false;
        const tail = fs.readFileSync(app[x].file!, 'utf8');
        const open = tail.includes(`"tool${num}"`) ? [toolResult(x, num)] : [];
        const r = note(x, 'r', num);
        // (a program the chat was taken from while it was cut off finishes its reply on a line that is no longer the chat: kept and shown, not the main one)
        if ((await hostOf(x)) !== x || onItsOwnCopy(x)) afterExit.add(r);
        return append(x, [...open, ...answer(x, r, 'end_turn')]);
      }
      // the person's close: the program ends, and the other computers are told
      case 'shut': if (app[d].open) { shut(d); await as(d, () => dev[d].svc.userClosedChat(CHAT, `shut-${newPress()}`)); } return;
      case 'close': if (app[d].open) { shut(d); await as(d, () => dev[d].svc.chatFeedPoke()); } return;
      case 'open': {
        if (app[d].open || (await hostOf(d)) !== d) return;
        // TIED TO TODAY (placedSessionOf: the file the mesh says it follows).
        // the two ways the real app does it: the Resume list (the file the mesh says it follows, else the chat's own), or the mesh starting it (another device opening it)
        const listed = chatFiles(d).find((f) => path.basename(f) === `${(native ? null : dev[d].svc.placedSessionOf?.(CHAT)) ?? SESSION}.jsonl`);
        if (s.settle && listed) return asked(d, listed);
        await drive(d, `open on ${d}`, () => dev[d].svc.startChatHere(CHAT)); return;
      }
      case 'continue': {
        // (the screens offer it only for a chat on another device, or on none)
        if (!offered && (await hostOf(d)) === d) return step({ k: 'open', d: s.d, settle: s.settle });
        const wasOpen = app[d].open; const owner = await hostOf(d); const saw = new Set(marksOf(await mainOf(d)));
        // what each writer's own screen held as the chat before the press: a connected presser must have been looking at it too
        const had = new Set<string>();
        for (const x of live().filter((y) => online(y))) for (const m of marksOf(await mainOf(x))) if (written.find((w) => w.id === m)?.on === x) had.add(m);
        const r = await drive(d, `Continue here on ${d}`, async () => {
          const res = await new MeshDevicesUi(dev[d].svc).continueHere({ chatId: CHAT, press: newPress() });
          // the window then resumes the chat where the answer says, whether or not the hand-over has started it already
          if (res.ok && !res.started) { const f = await record(d, res.sessionId); if (f) await asked(d, f); }
          return res;
        });
        trace?.(`    -> ${r instanceof Error ? r.message : JSON.stringify(r).slice(0, 120)}`);
        const ok = !(r instanceof Error) && (r as { ok?: boolean }).ok === true;
        lastPress = r as typeof lastPress;
        // nobody pressed Cancel in these sequences, so no press may end without a word
        if (!(r instanceof Error) && (r as { failure?: { reason: string } }).failure?.reason === 'cancelled') breaksNow('silent-press', `"Continue here" on ${d} was answered "cancelled"`);
        if (!(r instanceof Error) && !ok) unnamed(`"Continue here" on ${d}`, (r as { failure?: { reason: string } }).failure?.reason, live().find((x) => app[x].fault === 'old-stuck'));
        // two "Continue here"s by devices that did not know of each other: either may win
        // (and a later press by a device that knew of only one of the two beats neither for certain: nothing is claimed until everyone has agreed again)
        if (ok) { if (claim && !claim.aware.has(d)) rivals = true; claim = rivals ? null : { on: d, aware: new Set([d]) }; }
        // ("the chat is here but would not start" moved it all the same, as for a move: the earlier press no longer stands)
        if (!ok && !(r instanceof Error) && (r as { failure?: { reason: string; here?: boolean } }).failure?.reason === 'cannot-start' && (r as { failure?: { here?: boolean } }).failure?.here) claim = null;
        // a press may change the main chat only to what its person was looking at: anything it did not show may go to a second version, the rest must stay
        // ...and a line may be missing from that only if the presser was disconnected from whoever wrote it
        if (ok) for (const m of inMain) if (!saw.has(m)) {
          const from = written.find((w) => w.id === m)!.on;
          if (had.has(m) && !lagged.size && online(d)) breaksNow('press-lost-a-line', `${d} continued without ${m}, which ${from}, connected to it, showed in the chat`);
          inMain.delete(m);
        }
        told = dead.size || (r instanceof Error) ? null : { what: `Continue here on ${d}`, on: d, ok, wasOpen, owner, run: runOf(d), /* ("still arriving": the chat came and its file is not written yet) */ went: ['cannot-start', 'chat-arriving'].includes((r as { failure?: { reason?: string } }).failure?.reason ?? '') };
        return;
      }
      case 'probe': {
        const was = app[d].open;
        const gated = was ? held(d) : (await as(d, () => dev[d].svc.mustContinue(CHAT))) || !!(await as(d, () => dev[d].svc.runsElsewhere(CHAT)));
        // (a session that will not end, or a move of the chat still under way, says so itself)
        if (gated && app[d].fault !== 'old-stuck' && [undefined, 'closed'].includes(dev[d].svc.sendHeld(CHAT)?.why)) {
          if (!(await as(d, () => new MeshDevicesUi(dev[d].svc).chatFacts()))?.some((f) => f.chatId === CHAT)) breaksNow('no-way', `${d} takes no message and has nothing to ask about`);
          // the window restarts the chat in its tab
          Object.assign(app[d], { open: false, replying: false }); lastPress = null;
          await step({ k: 'continue', d: s.d, settle: s.settle }, true);
          const r = lastPress as { ok?: boolean; failure?: { reason: string } } | Error | null;
          if (!r || r instanceof Error || dead.size) return;
          // (a device whose program will not end gives nothing away: "Continue here" elsewhere is refused until it does)
          const stuck = r.failure?.reason === 'error' && live().some((x) => app[x].fault === 'old-stuck');
          if (!r.ok) { if (!stuck && !WAITS.includes(r.failure?.reason ?? '')) breaksNow('way-fails', `"Continue here" on ${d}: ${JSON.stringify(r)}`); if (was) { app[d].open = true; told = null; /* it had it open before the press: nothing was promised about that */ } return; }
          await W.elapse(3_000, 1_000);
          if (online(d) && (!app[d].open || held(d))) breaksNow('way-fails', `"Continue here" on ${d} said it worked, but it takes no message`);
        }
        if (app[d].open && !held(d)) await step({ k: 'say', d: s.d, settle: s.settle });
        return;
      }
      case 'offline': if (online(d) && live().filter(online).length > 1) { dev[d].carrier.setOnline(false); cut = true; } return;
      case 'online': { const off = online(d) ? live().find((x) => !online(x)) : d; if (off) dev[off].carrier.setOnline(true); return; }
      case 'old': {
        if (removed.size || dead.has(d) || !copies[d]) return;
        // what only this device ever held goes with the newer profile
        const was = online(d); shut(d); await W.stop(d);
        // words no other computer still in the set ever showed go with the newer profile, main chat included (another computer's, its writer lost for good, too)
        if (claim?.on === d) claim = null;
        cut = true;
        for (const m of written) if (![...(seenBy[m.id] ?? [])].some((x) => x !== d && !lost.has(x)) && (m.on === d || lost.has(m.on))) { exempt.add(m.id); inMain.delete(m.id); }
        fs.rmSync(W.dirs[d], { recursive: true }); fs.cpSync(copies[d], W.dirs[d], { recursive: true, preserveTimestamps: true });
        runs[d] = (runs[d] ?? 0) + 1; await boot(d); if (!was) dev[d].carrier.setOnline(false); await W.elapse(3_000, 1_000);
        return;
      }
      case 'restart': {
        const was = online(d);
        await W.stop(d); shut(d);
        runs[d] = (runs[d] ?? 0) + 1; await boot(d); if (!was) dev[d].carrier.setOnline(false);
        return;
      }
      case 'remove': {
        const by = live().find((x) => x !== d && online(x));
        if (!by || live().length < 3 || removed.size) return;
        await drive(by, `remove ${d}`, () => dev[by].svc.removeDevice(idOf(d)));
        cut = true; removed.add(d);
        // what only the removed device ever held goes with it
        gone(d);
        // (the remover killed in the middle of it may have told nobody: there is no removal to learn of yet)
        if (!dead.has(by)) await outOfMesh(d, s.settle);
        Object.assign(app[d], { open: false, replying: false });
        await dev[d].svc.stop(); dev[d].carrier.setOnline(false);
        return;
      }
      case 'lose': {
        // for good: off, never back, and nobody removes it
        if (live().length < 3 && !(live().length === 2 && live().some((x) => x !== d && online(x)))) return;
        if (lost.size || !live().some((x) => x !== d && online(x))) return;
        cut = true; lost.add(d); Object.assign(app[d], { open: false, replying: false }); gone(d);
        dev[d].carrier.setOnline(false); await dev[d].svc.stop();
        return;
      }
      case 'lag': lag(d, s.ms); return;
      case 'kill': if (online(d)) { armed[d] = s.after; armedOn[d] = s.on; } return;
      case 'write-fail': refusing[d] = { chat: s.chat, after: s.after, times: s.times }; return;
      case 'wait': await W.elapse(1_000 * (1 + Math.max(0, s.d) * 7), 1_000); return;
    }
  };

  try {
    hooks.fails = (file) => {
      const d = names.find((x) => file.startsWith(W.dirs[x] + path.sep)); const r = d ? refusing[d] : undefined;
      if (!d || !r || (r.chat && !(path.dirname(file) === recordDir(d) && /\.jsonl/.test(path.basename(file)))) || r.after-- > 0) return false;
      if (--r.times <= 0) delete refusing[d];
      trace?.(`    ${d} cannot write ${path.relative(W.dirs[d], file)}`);
      return true;
    };
    // a kill: from the armed write on, nothing this device writes reaches its disk, and it is off the network until it is started again
    hooks.dropped = (file) => {
      const d = names.find((x) => file.startsWith(W.dirs[x] + path.sep));
      if (killedRuns.has(born.getStore() ?? '')) return true;
      if (!d) return false;
      if (dead.has(d)) return true;
      if (armed[d] === undefined || !path.basename(file).startsWith(armedOn[d] ?? '') || armed[d]-- > 0) return false;
      delete armed[d]; dead.add(d); killedRuns.add(runOf(d)); cut = true; dev[d].carrier.setOnline(false); trace?.(`    ${d} is killed before writing ${path.relative(W.dirs[d], file)}`);
      return true;
    };
    for (const d of names) { app[d] = { open: false, replying: false, file: null, fault: null }; await boot(d); }
    const fileOn = (d: string): string => { fs.mkdirSync(recordDir(d), { recursive: true }); return path.join(recordDir(d), `${SESSION}.jsonl`); };
    const seed = (d: string): void => { app[d] = { open: true, replying: false, file: fileOn(d), fault: null, tab: 'run', wants: true }; };
    const turn = (num: number): Line[] => [prompt('A', note('A', 'p', num)), ...answer('A', note('A', 'r', num), 'end_turn')];
    /** The record's bytes as a sync before the Mesh would have left them on both computers: identical. */
    const bytes = (lines: Line[]): Buffer => Buffer.concat(lines.map((l) => (Buffer.isBuffer(l) ? l : nl(l as unknown as object))));
    const begin = (): Line[] => (native ? [header('A') as unknown as TranscriptEvent] : []);
    if (seq.both) {
      // the chat was on both computers before the Mesh: each has its own file and has it open
      seed('A'); seed('B');
      // (B's extra turn when it holds MORE is not one of the chat's promised lines: today it stays a second version beside A's shorter copy)
      const one = bytes([...begin(), ...turn(1)]); const two = seq.both === 'same' ? Buffer.alloc(0) : bytes(turn(2)); n = 2;
      // B holds more AND is the only one with it open: its longer copy is the chat
      const bOpen = seq.shut?.join() === 'A';
      if (seq.both === 'more' && !bOpen) written.splice(-2);
      fs.writeFileSync(app.A.file!, seq.both === 'less' ? Buffer.concat([one, two]) : one);
      fs.writeFileSync(app.B.file!, seq.both === 'more' ? Buffer.concat([one, two]) : one);
      for (const d of seq.shut ?? []) app[d].open = false;
    }
    await as('A', () => dev.A.svc.createSet());
    const notMuted = (): void => { if (seq.both && held('A') && held('B')) throw new Broken('muted-at-pairing', 'neither device takes a message while the two copies are first compared'); };
    for (const d of names.slice(1)) { await pair('A', d); notMuted(); }
    await W.until(() => { notMuted(); return names.every((d) => dev[d].svc.status().rosterCount >= names.length + 1); }, 'all know all', 90_000, 250);
    if (!seq.both) { seed('A'); fs.writeFileSync(app.A.file!, bytes(begin())); n = 1; await append('A', turn(1)); }
    else for (const d of ['A', 'B']) await as(d, () => dev[d].svc.chatFeedPoke());
    const start = seq.both === 'less' || (seq.both === 'more' && seq.shut?.join() === 'A') ? '«p1»«r1»«p2»«r2»' : '«p1»«r1»';
    await W.until(async () => { notMuted(); for (const d of names) if ((await mainOf(d)) !== start) return false; return true; }, 'everyone holds the chat', 90_000, 250);
    await settle();
    if (seq.steps.some((s) => s.k === 'old')) for (const d of names) {
      const was = { ...app[d] }; await W.stop(d); shut(d);
      copies[d] = `${W.dirs[d]}-old`; fs.cpSync(W.dirs[d], copies[d], { recursive: true, preserveTimestamps: true });
      runs[d] = (runs[d] ?? 0) + 1; await boot(d); Object.assign(app[d], was); await W.elapse(3_000, 1_000);
    }
    // with one of the two copies open, that computer keeps the chat, unless its copy lacks messages the closed one holds (then the closed, longer copy is the chat)
    if (seq.both && seq.shut?.length === 1) { const keeper = seq.shut[0] === 'A' && seq.both !== 'less' ? 'B' : 'A'; for (const d of names) if ((await hostOf(d)) !== keeper) throw new Broken('wrong-keeper', `${keeper} should keep the chat, and ${d} shows ${await hostOf(d)}`); }
    // the chat has one device now: the other's copy stays open, and asks before it takes a message
    for (const d of names) if (app[d].open && (await hostOf(d)) !== d) { if (!held(d)) throw new Broken('both-take-messages', `${d} and ${await hostOf(d)} both take messages for the chat after pairing`); extra.add(d); }
    for (const d of names) if (app[d].open && !extra.has(d) && held(d)) throw new Broken('muted-at-pairing', `${d} runs the chat but takes no message`);

    for (const [i, s] of seq.steps.entries()) {
      trace?.(`${i + 1}. ${describeStep(s)}`);
      tabHistory.push(`${i}: ${live().map((d) => `${d} tab=${app[d].tab} open=${app[d].open} wants=${app[d].wants} on=${online(d)}${app[d].wasStuck ? ' stuck' : ''}`).join(' | ')}`);
      told = null; exited = null;
      // (what an already-killed app throws on its way out is not a finding: it is about to be started again from its disk)
      await step(s).catch((e: unknown) => { if (!dead.size || e instanceof Broken) throw e; }); await revive();
      const quietNow = s.settle && await settle();
      if (!quietNow) await W.quiet();
      if (dead.size) { await revive(); if (quietNow) await settle(); }
      if (broke) throw broke;
      // a kill can also land while the checks are reading (a read can make the app write): that device is restarted and the checks are made again
      for (;;) {
        try { await check(quietNow); if (quietNow) await honest(); if (trace) await show(); } catch (e) { if (!dead.size) throw e; }
        if (!dead.size) break;
        told = null; await revive();
        if (quietNow) await settle();   // ("quiet" was said of the computers before one was killed)
      }
    }

    // ---- everyone back and quiet: everything holds, and the chat can still be moved and written to
    for (const d of Object.keys(armed)) delete armed[d];
    for (const d of Object.keys(refusing)) delete refusing[d];
    await revive();
    for (const d of live()) { dev[d].carrier.setOnline(true); app[d].fault = null; app[d].waiting = false; if (app[d].replying) await step({ k: 'finish', d: live().indexOf(d), settle: true }); }
    trace?.('--- everyone back');
    exited = null; wasOff = true; await settle(); if (broke) throw broke; await show(); await check(true);
    let host = live().find((d) => app[d].open && !(extra.has(d) && held(d)));
    for (let tries = 0; !host && tries < 3; tries++) {
      const d = live()[tries % live().length];
      trace?.(`--- continue on ${d}`); exited = null; await step({ k: 'continue', d: live().indexOf(d), settle: true }); await settle(); if (broke) throw broke; await show(); trace?.(W.logs.filter((l) => /take|place|become|session|beside|resum/i.test(l)).slice(-25).join('\n'));
      host = live().find((x) => app[x].open && !(extra.has(x) && held(x)));
    }
    if (!host) { breaksNow('refused-for-ever', 'all online and quiet, but "Continue here" never opens the chat'); return; }
    const to = live().find((d) => d !== host);
    if (to) {
      let r: unknown;
      const owner = await hostOf(host!);
      for (let tries = 0; tries < 3; tries++) { exited = null; r = await drive(host, `final move to ${to}`, () => dev[host!].svc.moveChatTo(idOf(to), CHAT, false, undefined, { press: newPress() })); if ((r as { ok?: boolean }).ok) break; await settle(); }
      if (!(r as { ok?: boolean }).ok) breaksNow('refused-for-ever', `all online and quiet, but the move from ${host} to ${to} answers ${JSON.stringify(r)}`);
      else {
      await moved(host!, owner);
      claim = null;   // (asked of the device that runs it, after everyone agreed)
      await settle(); trace?.(`--- moved ${host} to ${to}`); await show();
      if (!app[to].open || app[host!]?.open) breaksNow('refused-for-ever', `the move to ${to} said ok, but it runs on ${live().filter((d) => app[d].open).join(',') || 'nobody'}`);
      // (a copy left open from pairing that the chat then moved onto asks "Continue this chat here?" once, and is restarted)
      if (held(to) && extra.has(to)) { await step({ k: 'continue', d: live().indexOf(to), settle: true }, true); await settle(); if (broke) throw broke; }
      if (held(to)) breaksNow('refused-for-ever', `all online and quiet, but ${to}, which runs the chat, still refuses messages`);
      await step({ k: 'say', d: live().indexOf(to), settle: true });
      await settle(); if (broke) throw broke; trace?.(`--- said on ${to}`); await show(); await check(true);
      }
    }
    // and on every device "Continue here" works, and then a typed message is accepted there
    for (const d of live()) {
      trace?.(`--- final Continue here on ${d}`); exited = null; told = null; claim = null; lastPress = null;
      Object.assign(app[d], { open: false, replying: false });   // the window restarts the chat in its tab
      // WHY again while it is still arriving: the window goes on asking by itself for ten minutes (continue-wait.ts)
      type Answer = { ok?: boolean; failure?: { reason: string } } | Error | null;
      let r = null as Answer;
      for (let tries = 0; tries < 40; tries++) {
        await step({ k: 'continue', d: live().indexOf(d), settle: true }, true); await settle(); if (broke) throw broke;
        r = lastPress as Answer;
        if (!r || r instanceof Error || r.ok || !['chat-arriving', 'chat-checking'].includes(r.failure?.reason ?? '')) break;
        await W.elapse(15_000); Object.assign(app[d], { open: false, replying: false });
      }
      if (!r || r instanceof Error || !r.ok) throw new Broken('continue-refused', `all online and quiet, but "Continue here" on ${d} answers ${JSON.stringify(r)}`);
      if (!app[d].open || held(d)) breaksNow('way-fails', `"Continue here" on ${d} said it worked, but it takes no message`);
      await step({ k: 'say', d: live().indexOf(d), settle: true }); await settle(); if (broke) throw broke; await show(); await check(true);
    }
  } catch (e) {
    if (e instanceof Error) Object.assign(e, { traffic });
    throw e;
  } finally {
    hooks.dropped = null; hooks.fails = null;
    HostChange.prototype.handOver = realHandOver;
    // WHY woken: a program still "coming up" when a run fails would stay coming up into the next seed (one chat id, one list of starts in this process)
    for (const wake of asleep) wake();
    await new Promise<void>((r) => setImmediate(r));
    await W.stopAll();
    bindMoveHost(null); bindMeshHost(null); bindMeshWatcher(null); setActiveMeshUi(null);
    for (const d of Object.values(W.dirs)) fs.rmSync(d, { recursive: true, force: true });
  }
}

export const kindOf = (e: unknown): string => (e instanceof Broken ? e.kind : e instanceof Error ? `error: ${e.message.split('\n')[0].slice(0, 60)}` : String(e));
/** The shortest list of steps that still fails the same way (drop one at a time while it does). */
export async function shorten(seq: Sequence, kind: string, budget = 60): Promise<Sequence> {
  let best = seq;
  for (let i = best.steps.length - 1; i >= 0 && budget > 0; i--) {
    const smaller = { ...best, steps: best.steps.filter((_, j) => j !== i) };
    budget--;
    try { await run(smaller); } catch (e) { if (kindOf(e) === kind) best = smaller; }
  }
  return best;
}
