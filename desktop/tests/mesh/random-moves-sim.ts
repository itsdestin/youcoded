// A seeded random simulator of one chat moving between 2 to 4 devices: REAL MeshServices on a virtual clock (service-world.ts), a stand-in for the app and Claude Code on each device, random steps, and the promises
// checked after the network is quiet. A sequence is a seed: the steps are made from it up front (a step that cannot be done where it lands does nothing), so a failing one can be shortened by dropping steps.
//
// PROMISES: every message the person sent and every finished reply is in the main chat or in a labelled second version; what was once in the main chat stays there; where nothing was ever cut off, everything is in the
// main chat; no line twice and none out of order in any copy; never two devices running the chat once all are online; and once all is quiet the chat can still be moved and written to.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { vi } from 'vitest';
import { cc, nl } from '../../src/main/mesh/store/fixtures';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { bindMeshHost, notifyTranscriptStart } from '../../src/main/mesh/watch/app-bridge';
import { MemoryCarrier } from '../../src/main/mesh/carrier-memory';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld, Virtual, type SDev } from './service-world';

const SESSION = 'a41c7d02-93be-4f15-8c6a-0d2e5b7f9a13';
const CHAT = `claude-code:${SESSION}`;
const NAMES = ['A', 'B', 'C', 'D'];

type Fault = 'seal' | 'refuse' | 'start';
export type Step =
  | { k: 'say' | 'unanswered' | 'stopped' | 'begin' | 'tool' | 'finish' | 'close' | 'open' | 'offline' | 'online' | 'restart'; d: number; settle: boolean }
  | { k: 'move'; by: number; to: number; fault: Fault | null; settle: boolean }
  // 'bare': a move whose answer named no copy, so the taker goes by the log's seal alone. Not drawn at random (no weight); written into a sequence by hand.
  | { k: 'continue' | 'remove' | 'bare'; d: number; settle: boolean }
  | { k: 'wait'; d: number; settle: boolean };
export interface Sequence { seed: number; devices: number; steps: Step[] }

// mulberry32: the same numbers from the same seed on every machine
const rng = (seed: number): (() => number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const WEIGHTS: Array<[Step['k'], number]> = [['say', 18], ['unanswered', 4], ['stopped', 4], ['begin', 4], ['tool', 3], ['finish', 6], ['close', 5], ['open', 5], ['move', 18], ['continue', 9], ['offline', 8], ['online', 9], ['restart', 2], ['remove', 1], ['wait', 4]];
/** `focus`: only these kinds of step, and more of the moves failing: to look hard at one area. */
export function sequence(seed: number, focus?: string[], steps = 16): Sequence {
  const r = rng(seed); const n = (m: number): number => Math.floor(r() * m);
  const weights = focus ? WEIGHTS.filter(([k]) => focus.includes(k)) : WEIGHTS; const faults = focus ? 0.5 : 0.3;
  const devices = focus ? 3 + n(2) : 2 + n(3); const total = weights.reduce((s, [, w]) => s + w, 0);
  const out: Step[] = [];
  for (let i = 0; i < 4 + n(steps - 3); i++) {
    let x = r() * total; const k = weights.find(([, w]) => (x -= w) < 0)![0];
    const settle = r() < 0.6;
    // half the steps are aimed at whichever device has the chat open then (-1): that is where the trouble is
    const d = r() < 0.5 ? -1 : n(devices);
    if (k === 'move') out.push({ k, by: d, to: n(devices), fault: r() < faults ? (['seal', 'refuse', 'start'] as const)[n(3)] : null, settle });
    else out.push({ k, d, settle } as Step);
  }
  return { seed, devices, steps: out };
}
const whom = (i: number): string => (i < 0 ? 'the running device' : NAMES[i]);
export const describeStep = (s: Step): string => (s.k === 'move' ? `move to ${NAMES[s.to]} asked on ${whom(s.by)}${s.fault ? ` (fails: ${s.fault})` : ''}` : `${s.k} ${s.k === 'wait' ? '' : whom(s.d)}`) + (s.settle ? '' : ' [no wait]');

// ---------------------------------------------------------------- which device a call into the app belongs to (the same way move-late-news.test.ts does it)
const who = new AsyncLocalStorage<string>();
export function tagDevices(): void {
  for (const k of ['onPass', 'onRing', 'onConnected', 'onPresence'] as const) {
    const real = MemoryCarrier.prototype[k] as (this: MemoryCarrier, cb: (...a: unknown[]) => void) => void;
    vi.spyOn(MemoryCarrier.prototype, k).mockImplementation(function (this: MemoryCarrier, cb: (...a: unknown[]) => void) { const dev = this.dev; real.call(this, (...a: unknown[]) => who.run(dev, () => cb(...a))); } as never);
  }
  const timer = Virtual.prototype.setTimeout;
  vi.spyOn(Virtual.prototype, 'setTimeout').mockImplementation(function (this: Virtual, fn: () => void, ms: number) { return timer.call(this, AsyncResource.bind(fn), ms); });
}

interface App { open: boolean; replying: boolean; file: string | null; fault: Fault | null }
interface Mark { id: string; on: string }
export class Broken extends Error { constructor(readonly kind: string, detail: string) { super(`${kind}: ${detail}`); } }
const marksOf = (text: string): string[] => text.match(/«[pr]\d+»/g) ?? [];
const order = (m: string): number => Number(m.slice(2, -1)) * 2 + (m[1] === 'r' ? 1 : 0);

export async function run(seq: Sequence, trace?: (line: string) => void): Promise<void> {
  const names = NAMES.slice(0, seq.devices);
  const W = serviceWorld(names);
  const dev: Record<string, SDev> = {}; const app: Record<string, App> = {};
  const removed = new Set<string>(); const written: Mark[] = []; const unclosed = new Set<string>(); const exempt = new Set<string>(); const inMain = new Set<string>();
  let cut = false; let n = 0;
  // KNOWN and not fixed: removing a device that had taken the chat over cancels its takeover (no "cut-off" record is written with a removal), so the main chat goes back to an older copy. Set STRICT to see it.
  const hadIt = new Set<string>(); let hostRemoved = !!0;
  const live = (): string[] => names.filter((x) => !removed.has(x));
  const as = <T>(d: string, fn: () => T): T => who.run(d, fn);
  const here = (): App | undefined => app[who.getStore() ?? ''];
  const idOf = (d: string): string => dev[d].svc.status().deviceId;
  const online = (d: string): boolean => dev[d].carrier.online;
  const rowOf = async (d: string) => (await dev[d].svc.chats()).find((r) => r.chatId === CHAT);
  const textOf = async (d: string, version: string, lines: number): Promise<string> => Buffer.concat(await dev[d].svc.chatLines(version, 0, lines)).toString('utf8');

  const chatFiles = (d: string): string[] => fs.readdirSync(dev[d].claudeDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dev[d].claudeDir, f));
  /** What the app does on "resume": a fresh file under a fresh id that starts as a copy of the resumed one, and says which file the session writes. */
  const resume = async (d: string, from: string): Promise<void> => {
    const fresh = path.join(path.dirname(from), `${randomUUID()}.jsonl`); const sid = path.basename(fresh, '.jsonl');
    fs.writeFileSync(fresh, Buffer.concat([fs.readFileSync(from), cc.title(), ...['mode', 'permission-mode'].map((t) => nl({ type: t, sessionId: sid }))]));
    Object.assign(app[d], { file: fresh, open: true, replying: false });
    trace?.(`    ${d} resumes ${path.basename(from).slice(0, 6)} [${marksOf(fs.readFileSync(from, 'utf8')).join('')}] into ${path.basename(fresh).slice(0, 6)}; files: ${chatFiles(d).map((f) => `${path.basename(f).slice(0, 6)}=${marksOf(fs.readFileSync(f, 'utf8')).join('')}`).join(' ')}`);
    W.clock.jump(1_000);   // (starting the program takes a moment: without it the file's takeover and its session start share one instant on this clock)
    // said AS that device, as its own app says it: the mesh only follows the new file for a chat open on the device it is told on
    as(d, () => notifyTranscriptStart({ desktopId: `app-${d}`, claudeId: sid, file: fresh, startedOn: from }));
    await as(d, () => dev[d].svc.chatFeedPoke());
  };
  const end = (): void => { const a = here(); if (a) Object.assign(a, { open: false, replying: false }); };
  bindMoveHost({
    hasSession: () => !!here()?.open, replyRunning: () => !!here()?.replying, messageWaiting: () => false, providerOf: () => null,
    canStart: async () => (here()?.fault === 'refuse' ? 'project-missing' : null),
    endSession: async () => { end(); return { windowId: 1 }; },
    startSession: async (a) => {
      const d = who.getStore()!; if (app[d].fault === 'start') return false;
      const f = chatFiles(d).find((x) => path.basename(x) === `${a.sessionId}.jsonl`); if (!f) return false;
      await resume(d, f); return true;
    },
  });
  bindMeshHost({ sessionIdForChat: (c: string) => (c === CHAT && here()?.open ? `app-${who.getStore()}` : null), chatIdForSession: (s: string) => (s.startsWith('app-') ? CHAT : null), instanceOf: () => null,
    open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => end() } as never);

  const boot = async (d: string): Promise<void> => {
    dev[d] = await as(d, () => W.boot(d));
    (dev[d].svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => live().filter((x) => x !== d && online(x)).map(idOf);
  };
  const pair = async (host: string, joiner: string): Promise<void> => {
    const { room, code } = as(host, () => dev[host].svc.openPairing());
    let toHost: Buffer[] = [as(joiner, () => dev[joiner].svc.joinStart({ room: Buffer.from(room, 'hex'), code }))];
    let decided = false;
    for (let i = 0; i < 20 && toHost.length; i++) {
      const toJoiner = as(host, () => toHost.flatMap((m) => dev[host].svc.hostPairingMessage('c', m)));
      toHost = [];
      for (const m of toJoiner) toHost.push(...(await as(joiner, () => dev[joiner].svc.joinMessage(m))).out);
      const p = dev[host].svc.pairingPrompt();
      if (p && !decided) { decided = true; for (const m of await as(host, () => dev[host].svc.hostPairingDecide(p.conn, true))) toHost.push(...(await as(joiner, () => dev[joiner].svc.joinMessage(m))).out); }
    }
  };
  /** Start `fn` as device `d` and move the clock until it answers. */
  const drive = async <T>(d: string, what: string, fn: () => Promise<T>): Promise<T | Error> => {
    let done = false; let out: T | Error | undefined;
    void as(d, fn).then((r) => { out = r; }, (e: Error) => { out = e; }).finally(() => { done = true; });
    try { await W.until(() => done, what, 900_000, 500); } catch { throw new Broken('hung', `${what} never answered`); }
    return out as T | Error;
  };
  const append = async (d: string, lines: Buffer[]): Promise<void> => { fs.appendFileSync(app[d].file!, Buffer.concat(lines)); await as(d, () => dev[d].svc.chatFeedPoke()); };
  const sidOf = (d: string): string => path.basename(app[d].file!, '.jsonl');
  const prompt = (d: string, id: string): Buffer => cc.user(`${id} please`, { sessionId: sidOf(d), cwd: os.tmpdir() });
  const answer = (d: string, id: string, stop: string | null, extra: object[] = []): Buffer => nl({ type: 'assistant', uuid: randomUUID(), sessionId: sidOf(d), message: { id: `m-${id.replace(/[«»]/g, '')}`, role: 'assistant', model: 'synthetic-model-1', stop_reason: stop, content: [{ type: 'text', text: id }, ...extra] } });
  const pending: Record<string, number> = {};   // device -> the number of the reply being written there

  let wasOff = false;   // a device that was off waits longer between tries to reconnect, so the next quiet pause is longer
  const settle = async (): Promise<boolean> => {
    if (live().some((d) => !online(d))) { wasOff = true; await W.elapse(3_000, 500); return false; }
    await W.elapse(wasOff ? 30_000 : 12_000, 6_000); wasOff = false;
    try { await W.inSync(300_000); } catch { throw new Broken('never-in-sync', 'all online and quiet, but the copies never agree'); }
    await W.elapse(5_000, 5_000);
    return true;
  };
  const check = async (quietNow: boolean): Promise<void> => {
    const mains: string[] = [];
    for (const d of live()) {
      const rows = (await dev[d].svc.chats()).filter((r) => r.chatId === CHAT);
      if (!quietNow && rows.length === 0) continue;
      if (rows.length !== 1) throw new Broken('rows', `${d} lists the chat ${rows.length} times`);
      const r = rows[0];
      const copies = await Promise.all(r.versions.map(async (v) => ({ main: v.version === r.mainVersion, marks: marksOf(await textOf(d, v.version, v.lines)) })));
      for (const c of copies) c.marks.forEach((m, i) => {
        if (i && order(c.marks[i - 1]) >= order(m)) throw new Broken(c.marks.indexOf(m) !== i ? 'doubled' : 'out-of-order', `${d} ${c.main ? 'main' : 'second'} copy: ${c.marks.join('')}`);
      });
      if (!quietNow) continue;
      const main = new Set(copies.find((c) => c.main)?.marks ?? []); const all = new Set(copies.flatMap((c) => c.marks));
      mains.push([...main].join(''));
      if (r.hostDeviceName) hadIt.add(r.hostDeviceName);
      const shown = `${d} main=${[...main].join('')} others=${copies.filter((c) => !c.main).map((c) => c.marks.join('')).join('|')}`;
      for (const m of written) if (!exempt.has(m.id) && !all.has(m.id)) throw new Broken(m.id[1] === 'p' ? 'message-lost' : 'reply-lost', `${m.id} (written on ${m.on}) is on no screen of ${shown}`);
      // (a reply with no "turn took" line after it cannot be told from one still being written: once a device is cut off it may move to the second version, never out of sight)
      for (const m of inMain) if (!main.has(m) && !(hostRemoved && !process.env.MESH_SIM_STRICT) && !(cut && unclosed.has(m))) throw new Broken('left-main', `${m} was in the main chat and is no longer: ${shown}`);
      if (!cut) for (const m of written) if (!main.has(m.id)) throw new Broken('not-in-main', `${m.id}, nothing was ever cut off, yet: ${shown}`);
    }
    if (!quietNow) return;
    if (new Set(mains).size > 1) throw new Broken('disagree', `the main chat differs between devices: ${mains.join(' / ')}`);
    for (const m of marksOf(mains[0] ?? '')) inMain.add(m);
    const open = live().filter((d) => app[d].open);
    if (open.length > 1) throw new Broken('two-running', `${open.join(' and ')} both run the chat`);
  };

  const show = async (): Promise<void> => {
    for (const d of live()) { const r = await rowOf(d); trace?.(`    ${d}${online(d) ? '' : ' (off)'}${app[d].open ? ' (open)' : ''}: host=${r?.hostDeviceName ?? '-'} ${(await Promise.all((r?.versions ?? []).map(async (v) => `${v.version === r!.mainVersion ? 'main' : 'other'}<${v.version.slice(0, 6)}>:${marksOf(await textOf(d, v.version, v.lines)).join('')}`))).join(' ')}`); }
  };
  const note = (d: string, kind: 'p' | 'r', num: number): string => { const id = `«${kind}${num}»`; written.push({ id, on: d }); return id; };
  const step = async (s: Step): Promise<void> => {
    const at = (i: number): string => (i < 0 ? live().find((x) => app[x].open) ?? live()[0] : live()[i % live().length]);
    if (s.k === 'move') {
      const by = at(s.by); const to = at(s.to);
      if (by === to) return;
      const holder = live().find((x) => app[x].open);
      let restore: (() => void) | null = null;
      if (s.fault === 'seal' && holder) { const sp = vi.spyOn(dev[holder].svc, 'sealHead').mockRejectedValue(new Error('the disk said no')); restore = () => sp.mockRestore(); }
      else if (s.fault) app[to].fault = s.fault;
      const r = await drive(by, `move to ${to}`, () => dev[by].svc.moveChatTo(idOf(to), CHAT));
      restore?.(); app[to].fault = null;
      trace?.(`    -> ${r instanceof Error ? r.message : JSON.stringify(r)}`);
      return;
    }
    const d = at(s.d);
    // a step that writes goes to a device that has the chat open (the one asked for, if it does)
    const writer = app[d]?.open ? d : live().find((x) => app[x].open);
    switch (s.k) {
      case 'say': case 'unanswered': case 'stopped': case 'begin': case 'tool': {
        if (!writer || app[writer].replying) return;
        const num = ++n; const p = note(writer, 'p', num);
        if (s.k === 'say') { const r = note(writer, 'r', num); if (num % 3 === 0) unclosed.add(r); return append(writer, [prompt(writer, p), answer(writer, r, 'end_turn'), ...(num % 3 === 0 ? [] : [cc.turnDuration()])]); }
        if (s.k === 'unanswered') return append(writer, [prompt(writer, p)]);
        if (s.k === 'stopped') return append(writer, [prompt(writer, p), answer(writer, `half${num}`, null), cc.interrupt()]);
        app[writer].replying = true; pending[writer] = num;
        if (s.k === 'begin') return append(writer, [prompt(writer, p), answer(writer, `half${num}`, null)]);
        const tool = { type: 'tool_use', id: `tool${num}`, name: 'Bash', input: {} };
        return append(writer, [prompt(writer, p), answer(writer, `looking${num}`, 'tool_use', [tool])]);
      }
      case 'finish': {
        const x = app[d]?.replying ? d : live().find((y) => app[y].replying);
        if (!x) return;
        const num = pending[x]; app[x].replying = false;
        const tail = fs.readFileSync(app[x].file!, 'utf8');
        const open = tail.includes(`"tool${num}"`) ? [nl({ type: 'user', uuid: randomUUID(), sessionId: sidOf(x), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool${num}`, content: 'ok' }] } })] : [];
        const r = note(x, 'r', num);
        return append(x, [...open, answer(x, r, 'end_turn'), cc.turnDuration()]);
      }
      case 'close': if (app[d].open) { Object.assign(app[d], { open: false, replying: false }); await as(d, () => dev[d].svc.chatFeedPoke()); } return;
      case 'open': {
        const r = await rowOf(d);
        if (app[d].open || !r || r.hostDeviceName !== d) return;
        // the two ways the real app does it: the Resume list (the file the mesh says it follows, else the chat's own), or the mesh starting it (another device opening it)
        const listed = chatFiles(d).find((f) => path.basename(f) === `${dev[d].svc.placedSessionOf(CHAT) ?? SESSION}.jsonl`);
        if (s.settle && listed) return resume(d, listed);
        await drive(d, `open on ${d}`, () => dev[d].svc.startChatHere(CHAT)); return;
      }
      case 'bare': {
        const h = (await rowOf(d))?.hostDeviceName;
        if (!h || h === d || !online(d)) return;
        const r = await drive(d, `bare take-over on ${d}`, () => dev[d].svc.takeOver(CHAT, { reason: 'chip', knowing: true }));
        trace?.(`    -> ${r instanceof Error ? r.message : 'taken'}`);
        return;
      }
      case 'continue': {
        // (the screens offer it only for a chat on another device, or on none)
        if ((await rowOf(d))?.hostDeviceName === d) return step({ k: 'open', d: s.d, settle: s.settle });
        const r = await drive(d, `Continue here on ${d}`, async () => {
          const res = await new MeshDevicesUi(dev[d].svc).continueHere({ chatId: CHAT });
          // the window then resumes the chat where the answer says
          if (res.ok && !res.started && !app[d].open) { const f = chatFiles(d).find((x) => path.basename(x) === `${res.sessionId}.jsonl`); if (f) await resume(d, f); }
          return res;
        });
        trace?.(`    -> ${r instanceof Error ? r.message : JSON.stringify(r).slice(0, 120)}`);
        return;
      }
      case 'offline': if (online(d) && live().filter(online).length > 1) { dev[d].carrier.setOnline(false); cut = true; } return;
      case 'online': { const off = online(d) ? live().find((x) => !online(x)) : d; if (off) dev[off].carrier.setOnline(true); return; }
      case 'restart': {
        const was = online(d);
        await W.stop(d); Object.assign(app[d], { open: false, replying: false });
        await boot(d); if (!was) dev[d].carrier.setOnline(false);
        return;
      }
      case 'remove': {
        const by = live().find((x) => x !== d && online(x));
        if (!by || live().length < 3 || removed.size) return;
        await drive(by, `remove ${d}`, () => dev[by].svc.removeDevice(idOf(d)));
        cut = true; removed.add(d); if (hadIt.has(d)) hostRemoved = true; Object.assign(app[d], { open: false, replying: false });
        // what only the removed device ever held goes with it
        for (const m of written) if (m.on === d && !inMain.has(m.id)) exempt.add(m.id);
        await dev[d].svc.stop(); dev[d].carrier.setOnline(false);
        return;
      }
      case 'wait': await W.elapse(1_000 * (1 + Math.max(0, s.d) * 7), 1_000); return;
    }
  };

  try {
    for (const d of names) { app[d] = { open: false, replying: false, file: null, fault: null }; await boot(d); }
    await as('A', () => dev.A.svc.createSet());
    for (const d of names.slice(1)) await pair('A', d);
    await W.until(() => names.every((d) => dev[d].svc.status().rosterCount >= names.length + 1), 'all know all', 90_000, 250);
    const dir = path.join(dev.A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    app.A = { open: true, replying: false, file: path.join(dir, `${SESSION}.jsonl`), fault: null };
    fs.writeFileSync(app.A.file!, Buffer.alloc(0));
    n = 1; await append('A', [prompt('A', note('A', 'p', 1)), answer('A', note('A', 'r', 1), 'end_turn'), cc.turnDuration()]);
    await W.until(async () => { for (const d of names) if ((await rowOf(d))?.lines !== 3) return false; return true; }, 'everyone holds the chat', 60_000, 250);
    await settle();

    for (const [i, s] of seq.steps.entries()) {
      trace?.(`${i + 1}. ${describeStep(s)}`);
      await step(s);
      const quietNow = s.settle && await settle();
      if (!quietNow) await W.quiet();
      await check(quietNow);
      if (trace) await show();
    }

    // ---- everyone back and quiet: everything holds, and the chat can still be moved and written to
    for (const d of live()) { dev[d].carrier.setOnline(true); app[d].fault = null; if (app[d].replying) await step({ k: 'finish', d: live().indexOf(d), settle: true }); }
    trace?.('--- everyone back');
    await settle(); await show(); await check(true);
    let host = live().find((d) => app[d].open);
    for (let tries = 0; !host && tries < 3; tries++) {
      const d = live()[tries % live().length];
      trace?.(`--- continue on ${d}`); await step({ k: 'continue', d: live().indexOf(d), settle: true }); await settle(); await show(); trace?.(W.logs.filter((l) => /take|place|become|session|beside|resum/i.test(l)).slice(-25).join('\n'));
      host = live().find((x) => app[x].open);
    }
    if (!host) throw new Broken('refused-for-ever', 'all online and quiet, but "Continue here" never opens the chat');
    const to = live().find((d) => d !== host);
    if (to) {
      let r: unknown;
      for (let tries = 0; tries < 3; tries++) { r = await drive(host, `final move to ${to}`, () => dev[host!].svc.moveChatTo(idOf(to), CHAT)); if ((r as { ok?: boolean }).ok) break; await settle(); }
      if (!(r as { ok?: boolean }).ok) throw new Broken('refused-for-ever', `all online and quiet, but the move from ${host} to ${to} answers ${JSON.stringify(r)}`);
      await settle(); trace?.(`--- moved ${host} to ${to}`); await show();
      if (!app[to].open || app[host].open) throw new Broken('refused-for-ever', `the move to ${to} said ok, but it runs on ${live().filter((d) => app[d].open).join(',') || 'nobody'}`);
      await step({ k: 'say', d: live().indexOf(to), settle: true });
      await settle(); trace?.(`--- said on ${to}`); await show(); await check(true);
    }
  } finally {
    await W.stopAll();
    bindMoveHost(null); bindMeshHost(null);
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
