// Random sequences on ONE project kept by three computers with different home folders: share, copy, edit, rename, restart, away, Stop, sync again, remove, chats.
// Real services, real git, in-memory relay. Fixed cases and one seed run normally; many (from desktop/) with
//   MESH_PSIM_FROM=1000 MESH_PSIM_COUNT=100 npx vitest run tests/mesh/project-random.test.ts
// Add MESH_PSIM_KILL=1 to run each seed in a process of its own, kill it at a random moment (SIGKILL), start all three again from the disk and check.
// A failure prints its seed, what broke and the steps. MESH_PSIM_SEED=123 replays one. random-moves-sim.ts is the same idea for moving chats.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { MeshService } from '../../src/main/mesh/service';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { cc } from './support/store/fixtures';
import { rng } from './files/world';
import { serviceWorld, type SDev } from './service-world';
import { tmp, dropTmp } from './helpers';

const env = process.env;
const NAMES = ['A', 'B', 'C'] as const;
type N = typeof NAMES[number];
// WHY different shapes of home folder: a chat and a list name a folder as ONE computer spells it
const HOMES: Record<N, string[]> = { A: ['home', 'ann'], B: ['Users', 'Bo Smith'], C: ['data', 'u', 'zoë', 'files'] };
const WATCH = { debounceMs: 100, maxWaitMs: 400 };

let W: ReturnType<typeof serviceWorld> | null = null;
afterEach(async () => { await W?.stopAll(); W = null; vi.restoreAllMocks(); });

type Restore = (this: MeshService & { o: { userData: string } }, ...a: unknown[]) => Promise<void>;
const proto = MeshService.prototype as unknown as { restoreUnlisted: Restore };
const restoreReal = proto.restoreUnlisted;   // (taken once: each run patches it again)

interface Kept { home: string; folder: string | null; was: string | null; copying: boolean; stopped: string | null; stoppedNames: string[]; away: boolean; online: boolean; removed: boolean }
interface State extends Kept { dev: SDev }
/** What the harness knows, written by a process that is going to be killed. */
interface Journal { base: string; dirs: Record<N, string>; steps: Step[]; at: number; saved?: { s: Record<N, Kept>; written: string[]; removed: string[]; chats: Array<{ chat: string; on: N }>; strays: string[]; tok: number; broken: string[] } }
export type Step = { k: 'big' | 'copy-folder' | 'pair-again' | 'copy' | 'edit' | 'add' | 'delete' | 'rename' | 'move-folder' | 'restart' | 'away' | 'back' | 'stop' | 'again' | 'offline' | 'online' | 'remove' | 'chat' | 'settle'; d: N; e?: N; n: number };
const KINDS: Array<[Step['k'], number]> = [['edit', 20], ['add', 10], ['delete', 6], ['rename', 6], ['copy', 10], ['chat', 8], ['restart', 9], ['offline', 6], ['online', 8], ['settle', 10], ['away', 3], ['back', 5], ['stop', 4], ['again', 4], ['move-folder', 3], ['remove', 3], ['pair-again', 5], ['big', 4], ['copy-folder', 3]];

export function sequence(seed: number): Step[] {
  const r = rng(seed); const total = KINDS.reduce((s, [, w]) => s + w, 0);
  // (a file over 10 MB makes every round of saving read git's index, which is where a history that names a wrong folder breaks)
  const out: Step[] = [...(seed % 3 ? [] : [{ k: 'big' as const, d: 'A' as const, n: 0 }]), { k: 'copy', d: 'B', e: 'A', n: 0 }];
  if (r.chance(0.7)) out.push({ k: 'copy', d: 'C', e: r.chance(0.5) ? 'A' : 'B', n: 0 });
  for (let i = 0, len = 4 + r.int(10); i < len; i++) {
    let x = r() * total; const k = KINDS.find(([, w]) => (x -= w) < 0)![0];
    out.push({ k, d: r.pick([...NAMES]), e: r.pick([...NAMES]), n: r.int(1000) });
  }
  return out;
}
const describeStep = (s: Step): string => (s.k === 'copy' ? `copy to ${s.d} (from a chat on ${s.e})` : s.k === 'remove' ? `${s.e} removes ${s.d}` : `${s.k} ${s.d}`);

const walk = (root: string, rel = ''): string[] => fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => {
  const r = rel ? `${rel}/${e.name}` : e.name;
  if (rel === '' && e.name === '.youcoded') return [];
  return e.isDirectory() ? walk(root, r) : [r];
}).sort();
const BIG = 1_000_000;
const large = (file: string): boolean => fs.statSync(file).size > BIG;
const snapshot = (root: string): string => walk(root).map((f) => { const at = path.join(root, f); return `${f}=${large(at) ? crypto.createHash('sha1').update(fs.readFileSync(at)).digest('hex') : fs.readFileSync(at, 'utf8')}`; }).join('|');
const putJournal = (file: string, j: Journal): void => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(j)); fs.renameSync(`${file}.tmp`, file); };

/** `journal`: the file that lets the run be killed; when it already holds saved state, this run is the one that starts everything again. */
export async function run(steps: Step[], trace?: (l: string) => void, journal?: string): Promise<string[]> {
  const j = journal ? JSON.parse(fs.readFileSync(journal, 'utf8')) as Journal : null; const resumed = j?.saved;
  const broken: string[] = resumed?.broken ?? []; const breaks = (kind: string, detail: string): void => { if (!broken.some((b) => b.startsWith(`${kind}:`))) broken.push(`${kind}: ${detail}`); };
  W = serviceWorld([...NAMES], { files: true, ...(j ? { dirs: j.dirs } : {}) });
  const base = j?.base ?? tmp('psim-');
  // WHY: one disk, so another computer's folder (named by its chats) would be found here; on real computers it is not. Patched on the class: a start calls it before there is an instance to patch
  vi.spyOn(proto, 'restoreUnlisted').mockImplementation(async function (this: ThisParameterType<Restore>, ...a: unknown[]) {
    const n = NAMES.find((x) => world.dirs[x] === this.o.userData)!; const all = MeshService.prototype.chats;
    this.chats = async () => Promise.all((await all.call(this)).map(async (c) => (c.project && !(await this.localProjectFolder(c.project)).startsWith(path.join(base, n) + path.sep) ? { ...c, project: null } : c)));
    try { await restoreReal.apply(this, a); } finally { delete (this as { chats?: unknown }).chats; }
  });
  const world = W;
  const s = {} as Record<N, State>;
  // WHY names that are never removed: the app keeps "stopped" in a record that only grows, and takes off the list whatever folder carries that name (syncedProjectFolders)
  const lists = (n: N) => async () => { const at = s[n]?.folder; const off = !!at && s[n].stoppedNames.includes(path.basename(at)); return { on: at && !off ? [at] : [], off: off ? [at] : [], all: at ? [at] : [] }; };
  const boot = async (n: N, home: string): Promise<SDev> => {
    let svc: MeshService | null = null;
    // each computer is told only its own folder exists: the three share one disk
    const here = async (recorded: string): Promise<boolean> => { const p = svc ? await svc.localProjectFolder(recorded) : recorded; const at = s[n]?.folder; return !!p && !!at && (p === at || p.startsWith(`${at}${path.sep}`)) && fs.existsSync(p); };
    const d = await world.boot(n, { homeFolder: home, projectWatch: WATCH, projectIsHere: here, oldSyncTwoWay: () => false, syncedProjects: lists(n) });
    svc = d.svc;
    Object.assign(d.svc, { projectIsHereFor: here, devicesOnline: async () => NAMES.filter((x) => x !== n && s[x]?.online && !s[x].removed).map((x) => s[x].dev.svc.status().deviceId) });
    return d;
  };
  for (const n of NAMES) {
    const k: Kept = resumed?.s[n] ?? { home: path.join(base, n, ...HOMES[n]), folder: null, was: null, copying: false, stopped: null, stoppedNames: [], away: false, online: true, removed: false };
    fs.mkdirSync(k.home, { recursive: true });
    s[n] = k as State;
    // (what a killed step left half done on the disk itself)
    if (k.away && !fs.existsSync(`${k.folder}.away`)) k.away = false;
    if (!k.away && k.folder && !fs.existsSync(k.folder) && k.was && fs.existsSync(k.was)) k.folder = k.was;
    s[n].dev = await boot(n, k.home);
  }
  /** Every line ever typed, and every line a person themselves removed: the rest must survive. */
  const written = new Set<string>(resumed?.written); const removed = new Set<string>(resumed?.removed); let tok = resumed?.tok ?? 0;
  const chats: Array<{ chat: string; on: N }> = resumed?.chats ?? [];
  const strays: string[] = resumed?.strays ?? [];   // folders no longer used that may still hold a person's lines
  let at = 0;
  const save = (): void => {
    if (!journal || resumed) return;
    const kept = Object.fromEntries(NAMES.map((n) => { const { dev: _dev, ...k } = s[n]; return [n, k]; })) as Record<N, Kept>;
    putJournal(journal, { ...j!, at, saved: { s: kept, written: [...written], removed: [...removed], chats, strays, tok, broken } });
  };
  // a file is replaced whole, as an editor does it, so a kill cannot leave the harness's own half-written file
  const write = (root: string, f: string, lines: string[]): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); const temp = path.join(base, `writing-${process.pid}`); fs.writeFileSync(temp, lines.map((l) => `${l}\n`).join('')); fs.renameSync(temp, path.join(root, f)); };
  const read = (root: string, f: string): string[] => (large(path.join(root, f)) ? [] : fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter(Boolean));
  const line = (n: N): string => { const t = `${n}-line-${++tok}`; written.add(t); return t; };
  if (!resumed) {
    await s.A.dev.svc.createSet(); await world.pair('A', 'B'); await world.pair('A', 'C');
    await world.until(() => NAMES.every((n) => s[n].dev.svc.status().rosterCount >= 4), 'all know all', 120_000, 500);
    s.A.folder = path.join(s.A.home, 'work', `garden ${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(s.A.folder, { recursive: true });
    write(s.A.folder, 'notes.txt', [line('A'), line('A'), line('A')]);
    await s.A.dev.svc.shareFolder(s.A.folder);
  }

  const idsFile = (n: N): Record<string, string> => { try { return (JSON.parse(fs.readFileSync(path.join(world.dirs[n], 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> }).projects; } catch { return {}; } };
  const idsOf = (n: N): string[] => Object.values(idsFile(n));
  const has = (n: N): boolean => !!s[n].folder && !s[n].stopped && !s[n].away && !s[n].removed;
  const settleSome = async (rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      for (const n of NAMES) if (has(n) && s[n].online) await s[n].dev.svc.sharedProject(s[n].folder!)?.pump().catch((e) => trace?.(`    pump ${n}: ${String(e).slice(0, 80)}`));
      await world.elapse(1_000, 500);
    }
  };
  const answer = async <T>(p: Promise<T>): Promise<T | null> => {
    let done = false; let v: T | null = null; void p.then((x) => { v = x; done = true; }, () => { done = true; });
    await world.until(() => done, 'an answer', 600_000, 250); return v;
  };
  const startChat = async (n: N): Promise<string> => {
    const id = crypto.randomUUID(); const cwd = s[n].folder!; const file = path.join(s[n].dev.claudeDir, ccProjectSlug(cwd), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([cc.user('q', { sessionId: id, cwd }), cc.block('c1', 'end_turn', 'text', { sessionId: id }), cc.turnDuration()]));
    await s[n].dev.svc.chatFeedPoke();
    const chat = `claude-code:${id}`; chats.push({ chat, on: n }); save();
    await world.elapse(8_000, 1_000);
    return chat;
  };
  const restart = async (n: N): Promise<void> => {
    await world.stop(n);
    s[n].dev = await boot(n, s[n].home);
    if (!s[n].online) s[n].dev.carrier.setOnline(false);
    await answer(s[n].dev.svc.reconcileSyncedProjects());
  };

  // what a person does after "this device was removed": Join again with a code from a device they trust (the private calls are what joinWithCode does first)
  const pairAgain = async (n: N): Promise<void> => {
    const x = s[n]; const svc = x.dev.svc as unknown as { removedHere(): boolean; inSet(): boolean; learnRemoval(ms: number): Promise<void>; forgetRemovedSet(): Promise<void>; freshIdentityForRetry(): Promise<void> };
    x.online = true; x.dev.carrier.setOnline(true); s.A.online = true; s.A.dev.carrier.setOnline(true);
    await settleSome(2);
    if (svc.inSet() && !svc.removedHere()) await answer(svc.learnRemoval(2000));
    if (svc.inSet() && svc.removedHere()) await answer(svc.forgetRemovedSet());
    if (svc.inSet()) { breaks('never-learnt-removal', `${n} was removed and, back online, still thinks it is paired`); return; }
    await answer(svc.freshIdentityForRetry());
    try { await world.pair('A', n); } catch (e) { breaks('cannot-pair-again', `${n}: ${(e as Error).message.slice(0, 120)}`); return; }
    x.removed = false; save();
    await world.elapse(60_000, 5_000);
    await answer(x.dev.svc.reconcileSyncedProjects());
  };

  for (const st of resumed ? [] : steps) {
    const n = st.d; const x = s[n];
    at++; save();
    if (x.removed && st.k !== 'pair-again') continue;
    trace?.(describeStep(st));
    const files = x.folder && !x.away ? walk(x.folder).filter((f) => !f.startsWith('big')) : [];
    const pick = files.length ? files[st.n % files.length] : null;
    switch (st.k) {
      case 'big': if (x.folder && !x.away) { fs.writeFileSync(path.join(x.folder, 'big.bin'), Buffer.alloc(11 * 1024 * 1024, 65 + st.n % 26)); await settleSome(2); } break;
      // the folder is copied and the original deleted (a move across disks): new files on disk, the app closed or open. Or the copy is only made, and the original stays the project
      case 'copy-folder': {
        if (!x.folder || x.away || x.stopped) break;
        const from = x.folder; const to = `${from} copy`;
        if (fs.existsSync(to)) break;
        const closed = st.n % 2; if (closed) await world.stop(n);
        fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
        if (st.n % 3) { x.folder = to; x.was = from; save(); fs.rmSync(from, { recursive: true, force: true }); }
        strays.push(st.n % 3 ? from : to);
        if (closed) await restart(n); else await answer(x.dev.svc.reconcileSyncedProjects());
        break;
      }
      case 'pair-again': if (x.removed) await pairAgain(n); break;
      case 'add': if (x.folder && !x.away) write(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`, [...(fs.existsSync(path.join(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`)) ? read(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`) : []), line(n)]); break;
      case 'edit': if (pick) { const ls = read(x.folder!, pick); ls.splice(st.n % (ls.length + 1), 0, line(n)); write(x.folder!, pick, ls); } break;
      // (never the last file: an emptied folder is held back on purpose, and says so)
      case 'delete': if (pick && files.length > 1) { read(x.folder!, pick).forEach((t) => removed.add(t)); save(); fs.rmSync(path.join(x.folder!, pick)); } break;
      case 'rename': if (pick) { const to = `renamed-${st.n % 5}.txt`; if (!fs.existsSync(path.join(x.folder!, to))) fs.renameSync(path.join(x.folder!, pick), path.join(x.folder!, to)); } break;
      case 'settle': await settleSome(6); break;
      case 'offline': x.online = false; save(); x.dev.carrier.setOnline(false); break;
      case 'online': x.online = true; x.dev.carrier.setOnline(true); await settleSome(2); break;
      case 'restart':
        // half of them in the middle of a round of saving and sending
        if (st.n % 2 && has(n)) { void x.dev.svc.sharedProject(x.folder!)?.pump().catch(() => undefined /* benign: killed under it */); await world.elapse(st.n % 3 * 50, 50); }
        await restart(n); break;
      case 'away': if (x.folder && !x.away) { x.away = true; save(); fs.renameSync(x.folder, `${x.folder}.away`); if (st.n % 2) await restart(n); } break;
      case 'back': if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      case 'stop': if (x.folder && !x.stopped && !x.away) { x.stopped = x.folder; x.stoppedNames.push(path.basename(x.folder)); save(); await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      // switched on again: the one way it sticks in the app is under another folder name, after which the person says it is the same project
      case 'again': if (x.stopped && x.folder && !x.away) { const to = `${x.folder} again`; if (!fs.existsSync(to)) { x.was = x.folder; x.folder = to; x.stopped = null; save(); fs.renameSync(x.was, to); await answer(x.dev.svc.reconcileSyncedProjects()); } } break;
      // the person renames the project folder; the app's own project list follows, as Projects does
      case 'move-folder': if (x.folder && !x.away && !x.stopped) { const to = `${x.folder} v2`; if (!fs.existsSync(to)) { x.was = x.folder; x.folder = to; save(); fs.renameSync(x.was, to); if (st.n % 2) await restart(n); else await answer(x.dev.svc.reconcileSyncedProjects()); } } break;
      case 'chat': if (has(n)) await startChat(n); break;
      case 'remove': {
        const by = st.e!;
        if (by !== n && n !== 'A' && !s[by].removed && s[by].online) { await answer(s[by].dev.svc.removeDevice(x.dev.svc.status().deviceId)); x.removed = true; save(); await settleSome(3); }
        break;
      }
      case 'copy': {
        const from = st.e!;
        if (x.folder || from === n || !has(from) || !s[from].online || !x.online) break;
        const chat = await startChat(from);
        let facts = await answer(x.dev.svc.fetchProjectFacts(chat));
        // a folder is already there: the person says it is the same project
        if (facts?.ok && st.n % 4 === 1 && !facts.facts.existing) { write(facts.facts.destination, 'mine.txt', [line(n)]); facts = await answer(x.dev.svc.fetchProjectFacts(chat)); }
        if (!facts?.ok) { trace?.(`    facts: ${JSON.stringify(facts)}`); break; }
        const events: FetchEvent[] = []; const off = x.dev.svc.onFetchEvent((e) => events.push(e));
        x.folder = facts.facts.destination; x.copying = true; save();
        const went = await answer(x.dev.svc.fetchProject(chat, facts.facts.existing ? 'combine' : undefined));
        if (went?.ok) await world.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 600_000, 500);
        off();
        if (!went?.ok || events.some((e) => e.type === 'failed')) { trace?.(`    copy failed: ${JSON.stringify(went)} ${JSON.stringify(events.at(-1))}`); if (!fs.existsSync(x.folder) || !idsOf(n).includes(x.folder)) { strays.push(x.folder); x.folder = null; } }
        x.copying = false; save();
        break;
      }
    }
    save();
  }
  // a process that is going to be killed waits here for it, with everything still running
  if (journal && !resumed) { at = steps.length + 1; save(); await new Promise(() => undefined); }

  // ---- everyone back, everything quiet
  trace?.('--- everyone back');
  // (killed in the middle of removing a device: what the others say is what happened)
  if (resumed) {
    for (const n of NAMES) if (n !== 'A' && s.A.dev.svc.status().removedDevices.includes(s[n].dev.svc.status().deviceId)) s[n].removed = true;
    for (const n of NAMES) if (!s[n].removed && !s[n].dev.svc.status().inSet) s[n].removed = true;   // killed while pairing again: it asks once more below
  }
  for (const n of NAMES) if (resumed && s[n].removed) await pairAgain(n);
  for (const n of NAMES) {
    const x = s[n]; if (x.removed) continue;
    x.online = true; x.dev.carrier.setOnline(true);
    if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; }
    await restart(n);
  }
  // a copy that was cut off: it finishes by itself, or the person has nothing listed and starts again
  if (NAMES.some((n) => s[n].copying)) await world.elapse(300_000, 5_000);
  for (const n of NAMES) { const x = s[n]; if (x.copying && x.folder && !idsOf(n).includes(x.folder)) { strays.push(x.folder); x.folder = null; } x.copying = false; }
  const synced = NAMES.filter(has);
  await settleSome(4);
  // and something typed on each after that last restart: a history that stopped working says nothing until then
  for (const n of synced) if (fs.existsSync(s[n].folder!)) write(s[n].folder!, `last-${n}.txt`, [line(n)]);
  // a copy stopped and switched on again waits for the person to say it is the same project
  for (const n of synced) for (const p of await s[n].dev.svc.projectAttention()) if (p.attention.some((a) => a.reason === 'diverged')) { await answer(s[n].dev.svc.resetupProject(p.id)); await settleSome(4); }
  let same = 0;
  for (let i = 0; i < 40 && same < 3; i++) { await settleSome(2); same = new Set(synced.map((n) => snapshot(s[n].folder!))).size <= 1 ? same + 1 : 0; }

  for (const n of NAMES) {
    const x = s[n]; if (x.removed || !x.folder) continue;
    const listed = idsOf(n);
    if (x.stopped && (listed.length || x.dev.svc.sharedProject(x.folder))) breaks('stopped-came-back', `${n} pressed Stop and lists it again`);
    if (!x.stopped && !listed.includes(x.folder)) breaks('left-the-list', `${n} never pressed Stop; its list is ${JSON.stringify(listed)}, its folder ${x.folder}`);
  }
  const rows = await Promise.all(synced.map(async (n) => ({ n, shot: snapshot(s[n].folder!), says: (await s[n].dev.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)) })));
  if (new Set(rows.map((r) => r.shot)).size > 1) {
    const shown = rows.map((r) => `${r.n}[${r.says.join(',') || 'says nothing'}] ${walk(s[r.n].folder!).join(' ')}`).join(' / ');
    breaks(rows.some((r) => r.says.length) ? 'not-equal' : 'not-equal-and-silent', shown);
  }
  // a line a person typed and did not delete is somewhere: in a synced folder once they agree, else still on the disk of whoever typed it
  const anywhere = new Set([...NAMES.map((n) => s[n].folder), ...strays].flatMap((f) => (f && fs.existsSync(f) ? walk(f).flatMap((g) => read(f, g)) : [])));
  for (const t of written) if (!removed.has(t) && !anywhere.has(t)) breaks('line-lost', `${t} is on no computer`);
  for (const r of rows) for (const t of written) {
    // (typed on a computer that syncs now, so it has had every chance to travel)
    if (!removed.has(t) && synced.includes(t[0] as N) && !r.shot.includes(`${t}\n`) && new Set(rows.map((y) => y.shot)).size === 1) breaks('line-not-everywhere', `${t} is missing on ${r.n}`);
  }
  for (const { chat, on } of chats) for (const n of synced) {
    const row = (await s[n].dev.svc.chats()).find((c) => c.chatId === chat);
    if (!row?.project) continue;
    const at = await s[n].dev.svc.localProjectFolder(row.project);
    if (at !== s[n].folder) breaks(n === on ? 'chat-lost-own-project' : 'chat-cannot-find-project', `a chat started on ${on} means ${at} on ${n}, which keeps the project in ${s[n].folder}`);
  }
  await world.stopAll(); W = null;
  return broken;
}

const KEPT: Record<string, Step[]> = {
  'a project with a big file, copied, keeps syncing after restarts': [{ k: 'big', d: 'A', n: 0 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'restart', d: 'B', n: 0 }, { k: 'edit', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }],
  'copied, edited on both sides while apart, restarted, renamed, stopped and on again': [
    { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'offline', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 1 }, { k: 'edit', d: 'B', n: 2 }, { k: 'restart', d: 'B', n: 0 }, { k: 'online', d: 'B', n: 0 }, { k: 'settle', d: 'A', n: 0 },
    { k: 'move-folder', d: 'B', n: 1 }, { k: 'add', d: 'B', n: 1 }, { k: 'stop', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 3 }, { k: 'restart', d: 'B', n: 0 }, { k: 'again', d: 'B', n: 0 },
  ],
  'a device removed, changing files while it is out, and paired again': [
    { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'remove', d: 'B', e: 'A', n: 0 }, { k: 'edit', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }, { k: 'pair-again', d: 'B', n: 0 }, { k: 'settle', d: 'A', n: 0 },
  ],
  'the folder copied to a new place while the app was closed': [{ k: 'big', d: 'A', n: 1 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'copy-folder', d: 'B', n: 1 }, { k: 'edit', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }],
};

/** One seed in a process of its own, killed somewhere in its steps, then everything started again from the disk. */
async function killed(seed: number, say: (l: string) => void): Promise<string[]> {
  const r = rng(seed + 7_000_000); const steps = sequence(seed);
  const base = tmp('psim-'); const journal = path.join(tmp('psim-journal-'), 'journal.json'); const log = `${journal}.log`;
  putJournal(journal, { base, dirs: Object.fromEntries(NAMES.map((n) => [n, tmp(`psim-${n}-`)])) as Record<N, string>, steps, at: 0 });
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join('node_modules', 'vitest', 'vitest.mjs'), 'run', 'tests/mesh/project-random.test.ts', '-t', 'until it is killed', '--maxWorkers=1'], { env: { ...env, MESH_PSIM_CHILD: journal, MESH_PSIM_COUNT: '', MESH_PSIM_SEED: '', MESH_PSIM_KILL: '' }, detached: true, stdio: ['ignore', out, out] });
  let ended = false; const gone = new Promise<void>((done) => child.on('exit', () => { ended = true; done(); }));
  const atStep = 1 + r.int(steps.length + 1); const after = r.int(4_000);
  const now = (): number => (JSON.parse(fs.readFileSync(journal, 'utf8')) as Journal).at;
  try {
    await vi.waitFor(() => { if (!ended && now() < atStep) throw new Error('not yet'); }, { timeout: 900_000, interval: 50 });
    // the random moment itself: any instant of what the three are doing
    await new Promise((done) => setTimeout(done, after));
    if (ended) return [`crashed: the process ended by itself: ${fs.readFileSync(log, 'utf8').split('\n').filter((l) => /Error|expected/.test(l)).slice(0, 2).join(' ').slice(0, 200)}`];
  } finally {
    if (!ended) process.kill(-child.pid!, 'SIGKILL');   // the group: its workers and whatever git they had started
    await gone; fs.closeSync(out);
  }
  say(`    killed ${seed} in step ${atStep} of ${steps.length}, ${after} ms in: ${steps[atStep - 1] ? describeStep(steps[atStep - 1]) : 'all done'}`);
  return run(steps, env.MESH_PSIM_SEED ? say : undefined, journal);
}

describe('one project on three computers, random steps', () => {
  // the process that gets killed (started by `killed` above)
  it.runIf(env.MESH_PSIM_CHILD)('runs until it is killed', async () => { await run((JSON.parse(fs.readFileSync(env.MESH_PSIM_CHILD!, 'utf8')) as Journal).steps, undefined, env.MESH_PSIM_CHILD); }, 900_000);
  if (env.MESH_PSIM_CHILD) return;
  const asked = !!env.MESH_PSIM_SEED || !!env.MESH_PSIM_COUNT;
  if (!asked) for (const [name, steps] of Object.entries(KEPT)) it(name, async () => { expect(await run(steps, env.TRACE ? (l) => console.log(l) : undefined)).toEqual([]); }, 600_000);
  const seeds = env.MESH_PSIM_SEED ? [Number(env.MESH_PSIM_SEED)] : env.MESH_PSIM_COUNT ? Array.from({ length: Number(env.MESH_PSIM_COUNT) }, (_, i) => Number(env.MESH_PSIM_FROM ?? 0) + i) : [1];
  it(`${seeds.length} seeded sequences keep every promise`, async () => {
    const say = (l: string): void => { if (env.MESH_PSIM_OUT) fs.appendFileSync(env.MESH_PSIM_OUT, `${l}\n`); else if (asked) process.stdout.write(`${l}\n`); };
    const failed: string[] = [];
    for (const seed of seeds) {
      const steps = sequence(seed); const t0 = performance.now();
      let out: string[];
      try { out = env.MESH_PSIM_KILL ? await killed(seed, say) : await run(steps, env.MESH_PSIM_SEED ? say : undefined); }
      catch (e) { out = [`crashed: ${(e as Error).message.split('\n')[0].slice(0, 200)}`]; await W?.stopAll(); W = null; }
      say(`ran ${seed} ${Math.round(performance.now() - t0)}ms ${out.length ? 'FAIL' : 'ok'}`);
      for (const o of out) say(`FAIL ${seed} ${o}`);
      if (out.length) { say(`    steps ${seed}: ${steps.map(describeStep).join(' ; ')}`); failed.push(`${seed} ${out[0]}`); }
      else dropTmp();   // a failed seed's folders stay until the test ends
    }
    expect(failed, failed.join('\n')).toEqual([]);
  }, 24 * 3_600_000);
});
