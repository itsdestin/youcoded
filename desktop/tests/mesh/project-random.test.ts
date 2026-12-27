// Random sequences on ONE project kept by three computers with different home folders: share, copy, edit, rename, restart, away, Stop, sync again, remove, chats.
// Real services, real git, in-memory relay. Fixed cases and one seed run normally; many (from desktop/) with
//   MESH_PSIM_FROM=1000 MESH_PSIM_COUNT=100 npx vitest run tests/mesh/project-random.test.ts
// Even seeds keep the project outside YouCoded Projects (kept by the saved list; Stop goes by the shared id). MESH_PSIM_MIXED=1: the other computers write fields C has never heard of.
// Add MESH_PSIM_KILL=1 to run each seed in a process of its own, kill it at a random moment (SIGKILL), start all three again from the disk and check.
// A failure prints its seed, what broke and the steps. MESH_PSIM_SEED=123 replays one. random-moves-sim.ts is the same idea for moving chats.
import { liveStops } from '../../src/main/mesh/control/settings';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { MeshService } from '../../src/main/mesh/service';
import { MeshProjects } from '../../src/main/mesh/service-projects';
import { meshRootPaths } from '../../src/main/mesh/files/mesh-roots';
import { addFolder, listPickerFolders, listSharedFolder, removeFolder } from '../../src/main/folders-service';
import { projectKey } from '../../src/main/mesh/control/settings';
import { ensureProjectEntry, repairProjectRecords, projectRecordsReadable, readProjectRegistry, setProjectStopped } from '../../src/main/sync-spaces/project-registry';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { cc } from './support/store/fixtures';
import { rng } from './files/world';
import { serviceWorld, type SDev } from './service-world';
import { tmp, dropTmp } from './helpers';

// ids of the computers that play the newer build (mixed runs); C is the older one
const newer = vi.hoisted(() => ({ ids: new Set<string>(), wrote: 0 }));
vi.mock('../../src/main/mesh/crypto/roster', async (load) => {
  const real = await load<typeof import('../../src/main/mesh/crypto/roster')>();
  return { ...real, signEntry: ((who, f) => {
    if (!newer.ids.has(who.deviceId.toString('hex')) || !f.body || typeof f.body !== 'object') return real.signEntry(who, f);
    newer.wrote++;
    return real.signEntry(who, { ...f, body: { ...(f.body as object), newerField: { added: 'later' } } as never });
  }) as typeof real.signEntry };
});
const env = process.env;
const NAMES = ['A', 'B', 'C'] as const;
type N = typeof NAMES[number];
// WHY different shapes of home folder: a chat and a list name a folder as ONE computer spells it
const HOMES: Record<N, string[]> = { A: ['home', 'ann'], B: ['Users', 'Bo Smith'], C: ['data', 'u', 'zoë', 'files'] };
const WATCH = { debounceMs: 100, maxWaitMs: 400 };

let W: ReturnType<typeof serviceWorld> | null = null;
afterEach(async () => { await W?.stopAll(); W = null; vi.restoreAllMocks(); });

type Restore = (this: MeshProjects, ...a: unknown[]) => Promise<void>;
const proto = MeshProjects.prototype as unknown as { restoreUnlisted: Restore };
const restoreReal = proto.restoreUnlisted;   // (taken once: each run patches it again)

interface Kept { home: string; folder: string | null; was: string | null; copying: boolean; stopped: string | null; away: boolean; online: boolean; removed: boolean; removedHere: boolean; movedIn: boolean; presses: number }
interface State extends Kept { dev: SDev }
/** What the harness knows, written by a process that is going to be killed. */
interface Journal { base: string; dirs: Record<N, string>; steps: Step[]; at: number; saved?: { s: Record<N, Kept>; written: string[]; removed: string[]; chats: Array<{ chat: string; on: N }>; strays: string[]; tok: number; broken: string[]; stoppedAll: boolean } }
export type Step = { k: 'keep-profile' | 'old-profile' | 'outside' | 'remove-here' | 'add-again' | 'turn-on' | 'move-into' | 'enable' | 'damage' | 'big' | 'copy-folder' | 'pair-again' | 'copy' | 'edit' | 'add' | 'delete' | 'rename' | 'move-folder' | 'restart' | 'away' | 'back' | 'stop' | 'again' | 'offline' | 'online' | 'remove' | 'chat' | 'settle'; d: N; e?: N; n: number };
const KINDS: Array<[Step['k'], number]> = [['edit', 20], ['add', 10], ['delete', 6], ['rename', 6], ['copy', 10], ['chat', 8], ['restart', 9], ['offline', 6], ['online', 8], ['settle', 10], ['away', 3], ['back', 5], ['stop', 4], ['again', 4], ['move-folder', 3], ['remove', 3], ['pair-again', 5], ['big', 4], ['copy-folder', 3], ['remove-here', 5], ['add-again', 3], ['turn-on', 5], ['move-into', 4], ['enable', 6], ['damage', 4], ['keep-profile', 5], ['old-profile', 8]];

export function sequence(seed: number): Step[] {
  const r = rng(seed); const total = KINDS.reduce((s, [, w]) => s + w, 0);
  // (a file over 10 MB makes every round of saving read git's index, which is where a history that names a wrong folder breaks)
  const out: Step[] = [...(seed % 2 ? [] : [{ k: 'outside' as const, d: 'A' as const, n: 0 }]), ...(seed % 3 ? [] : [{ k: 'big' as const, d: 'A' as const, n: 0 }]), { k: 'copy', d: 'B', e: 'A', n: 0 }];
  if (r.chance(0.7)) out.push({ k: 'copy', d: 'C', e: r.chance(0.5) ? 'A' : 'B', n: 0 });
  for (let i = 0, len = 4 + r.int(10); i < len; i++) {
    let x = r() * total; const k = KINDS.find(([, w]) => (x -= w) < 0)![0];
    out.push({ k, d: r.pick([...NAMES]), e: r.pick([...NAMES]), n: r.int(1000) });
  }
  // WHY a story as well: "switch it on again" means nothing until that computer stopped it, which chance alone seldom builds
  if (r.chance(0.75)) {
    const d = r.pick(['A', ...out.filter((x) => x.k === 'copy').map((x) => x.d)] as N[]);
    const first: Step['k'] = seed % 2 ? 'stop' : r.pick(['remove-here', 'remove-here', 'stop']);
    const then: Array<Step['k']> = seed % 2 ? ['again', 'damage', 'restart', 'edit'] : ['add-again', 'turn-on', 'move-into', 'enable', 'enable', 'damage', 'restart', 'edit', 'offline', 'online'];
    let at = out.map((x) => x.k).lastIndexOf('copy') + 1;
    for (const k of [first, ...Array.from({ length: 2 + r.int(4) }, () => r.pick(then))]) { at += r.int(3); out.splice(Math.min(at, out.length), 0, { k, d, e: d, n: r.int(1000) }); at++; }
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
    const n = NAMES.find((x) => world.dirs[x] === this.mesh.o.userData)!; const svc = this.mesh; const all = MeshService.prototype.chats;
    svc.chats = async () => Promise.all((await all.call(svc)).map(async (c) => (c.project && !(await this.localProjectFolder(c.project)).startsWith(path.join(base, n) + path.sep) ? { ...c, project: null } : c)));
    try { await restoreReal.apply(this, a); } finally { delete (svc as { chats?: unknown }).chats; }
  });
  const world = W;
  const s = {} as Record<N, State>;
  const outside = steps.some((x) => x.k === 'outside');
  let stoppedAll = resumed?.stoppedAll ?? false;   // Stop syncing pressed on a folder outside Projects: it goes by the shared id, for good
  const personal = (n: N): string => path.join(base, n, 'personal');
  const listFile = (n: N): string => path.join(base, n, 'saved-folders.json');
  const inProjects = (n: N): string | null => (s[n]?.folder && (!outside || s[n].movedIn) ? s[n].folder : null);
  // the answer sync-spaces/service.ts syncedProjectFolders gives, over this computer's own records
  const lists = (n: N) => async () => {
    const at = inProjects(n);
    if (at && fs.existsSync(at)) ensureProjectEntry(personal(n), { name: path.basename(at), repoName: 'r' });
    const broken = await repairProjectRecords(personal(n), () => 'r', async (name) =>
      // (in the app a stop by name is also written to the Mesh, by a bridge these computers do not run)
      (!!s[n].stopped && path.basename(s[n].stopped!) === name) || liveStops(await s[n].dev?.svc.settingsOf(projectKey(name)) ?? {}).length > 0);
    const unsure = !(await projectRecordsReadable(personal(n)));
    const off = !!at && (await readProjectRegistry(personal(n))).some((e) => e.state === 'stopped' && e.name === path.basename(at));
    return { on: at && !off ? [at] : [], off: at && off ? [at] : [], all: at ? [at] : [], unsure, damaged: at && broken.includes(path.basename(at)) ? [at] : [] };
  };
  const boot = async (n: N, home: string): Promise<SDev> => {
    let svc: MeshService | null = null;
    // each computer is told only its own folder exists: the three share one disk
    const here = async (recorded: string): Promise<boolean> => { const p = svc ? await svc.localProjectFolder(recorded) : recorded; const at = s[n]?.folder; return !!p && !!at && (p === at || p.startsWith(`${at}${path.sep}`)) && fs.existsSync(p); };
    const d = await world.boot(n, { homeFolder: home, projectWatch: WATCH, projectIsHere: here, oldSyncTwoWay: () => false, syncedProjects: lists(n), listProject: (f: string) => listSharedFolder(f, listFile(n)) });
    svc = d.svc;
    Object.assign(d.svc, { projectIsHereFor: async (p: string) => (await here(p)) && MeshService.prototype.projectIsHereFor.call(d.svc, p), devicesOnline: async () => NAMES.filter((x) => x !== n && s[x]?.online && !s[x].removed).map((x) => s[x].dev.svc.status().deviceId) });
    return d;
  };
  for (const n of NAMES) {
    const k: Kept = resumed?.s[n] ?? { home: path.join(base, n, ...HOMES[n]), folder: null, was: null, copying: false, stopped: null, away: false, online: true, removed: false, removedHere: false, movedIn: false, presses: 0 };
    fs.mkdirSync(k.home, { recursive: true });
    s[n] = k as State;
    // (what a killed step left half done on the disk itself)
    if (k.away && !fs.existsSync(`${k.folder}.away`)) k.away = false;
    if (!k.away && k.folder && !fs.existsSync(k.folder) && k.was && fs.existsSync(k.was)) k.folder = k.was;
    s[n].dev = await boot(n, k.home);
  }
  /** Every line ever typed, and every line a person themselves removed: the rest must survive. */
  const written = new Set<string>(resumed?.written); const removed = new Set<string>(resumed?.removed); let tok = resumed?.tok ?? 0;
  // who pressed Stop for every computer, and whether that press could be sent at once
  let stopper: { n: N; sent: boolean } | null = null;
  const chats: Array<{ chat: string; on: N }> = resumed?.chats ?? [];
  const strays: string[] = resumed?.strays ?? [];   // folders no longer used that may still hold a person's lines
  let at = 0;
  const save = (): void => {
    if (!journal || resumed) return;
    const kept = Object.fromEntries(NAMES.map((n) => { const { dev: _dev, ...k } = s[n]; return [n, k]; })) as Record<N, Kept>;
    putJournal(journal, { ...j!, at, saved: { s: kept, written: [...written], removed: [...removed], chats, strays, tok, broken, stoppedAll } });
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
  if (env.MESH_PSIM_MIXED) for (const n of ['A', 'B'] as const) newer.ids.add(s[n].dev.svc.status().deviceId);

  const idsFile = (n: N): Record<string, string> => { try { return (JSON.parse(fs.readFileSync(path.join(world.dirs[n], 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> }).projects; } catch { return {}; } };
  const idsOf = (n: N): string[] => Object.values(idsFile(n));
  const has = (n: N): boolean => !!s[n].folder && !s[n].stopped && !s[n].removedHere && !stoppedAll && !s[n].away && !s[n].removed;
  const listed = (n: N, f: string): boolean => f === inProjects(n) || listPickerFolders(listFile(n)).some((e) => path.resolve(e.path) === f);
  const shared = (n: N): boolean => !!s[n].folder && s[n].dev.svc.projectShared(s[n].folder!);
  // what must hold at any moment
  const promises = (after: string): void => {
    for (const n of NAMES) {
      const x = s[n]; if (x.removed) continue;
      for (const f of meshRootPaths().filter((p) => p.startsWith(path.join(base, n) + path.sep))) {
        if (!x.dev.svc.projectShared(f)) breaks('says-synced-but-is-not', `after ${after}: ${n} shows ${f} as synced and does not sync it`);
        if (!listed(n, f) && fs.existsSync(f)) breaks('syncs-unlisted', `after ${after}: ${n} syncs ${f}, which is on none of its lists`);
      }
      if ((x.removedHere || x.stopped) && shared(n)) breaks('stop-undone', `after ${after}: ${n} syncs a folder the person ${x.removedHere ? 'removed' : 'stopped'} there`);
    }
  };
  /** Stop or Remove: not one file of the folder goes. */
  const keepingFiles = async (n: N, what: string, press: () => Promise<unknown>): Promise<void> => {
    const root = s[n].folder!; const before = walk(root).map((f) => [f, fs.statSync(path.join(root, f)).size] as const);
    await press();
    for (const [f, size] of before) if (!fs.existsSync(path.join(root, f)) || fs.statSync(path.join(root, f)).size < size) breaks(`${what}-deleted-a-file`, `${n}: ${f}`);
  };
  const reconcile = (n: N): Promise<unknown> => answer(s[n].dev.svc.reconcileSyncedProjects());
  // "Waiting" is true, and allowed, for one thing only: a big file this computer still lacks, which is whole on a computer that has stopped syncing and on no other
  const onlyStoppedHaveIt = async (n: N): Promise<boolean> => {
    const p = s[n].dev.svc.sharedProject(s[n].folder!) as unknown as { state: { held?: Record<string, { why: string }> }; headNotes(): Promise<Map<string, { note: { sha: string } }>> };
    const held = Object.entries(p.state.held ?? {});
    const notes = await p.headNotes();
    return held.length > 0 && held.every(([rel, h]) => {
      const holders = NAMES.filter((m) => { const at = s[m].folder; const f = at && path.join(s[m].away ? `${at}.away` : at, rel); return !!f && fs.existsSync(f) && crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') === notes.get(rel)?.note.sha; });
      return h.why === 'arriving' && holders.length > 0 && holders.every((m) => !!s[m].stopped);
    });
  };
  // "Waiting" may trail what another computer was last heard to keep by a few minutes, never longer
  const fewMinutes = async (who: readonly N[]): Promise<void> => { if (who.some((n) => s[n].dev.svc.waitingProjects().length)) { await world.elapse(10 * 60_000, 10_000); await settleSome(2); } };
  const settleSome = async (rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      for (const n of NAMES) if (has(n) && s[n].online) await s[n].dev.svc.sharedProject(s[n].folder!)?.pump().catch((e) => trace?.(`    pump ${n}: ${String(e).slice(0, 80)}`));
      await world.elapse(1_000, 500);
    }
    for (const n of NAMES) if (!s[n].removed) await reconcile(n);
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
    const x = s[n]; const svc = x.dev.svc.deviceOwner as unknown as { removedHere(): boolean; inSet(): boolean; learnRemoval(ms: number): Promise<void>; forgetRemovedSet(): Promise<void>; freshIdentityForRetry(): Promise<void> };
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

  // ---- "an old copy of this computer is put back" (tester, 2026-12-27): the app's own folder and everything in the person's home, as they were
  const kept: Partial<Record<N, { folder: string; at: string }>> = {};
  const profile = (n: N): string[] => [path.join(base, n), world.dirs[n]];
  /** Copied INTO the folder that is there: a put-back keeps the folders themselves (a new folder in their place is another story, `copy-folder`). */
  const replaceWith = (from: string, to: string): void => {
    fs.mkdirSync(to, { recursive: true });
    const there = new Set(fs.readdirSync(from));
    for (const f of fs.readdirSync(to)) if (!there.has(f)) fs.rmSync(path.join(to, f), { recursive: true, force: true });
    for (const f of there) {
      const a = path.join(from, f); const b = path.join(to, f); const k = fs.lstatSync(a);
      if (k.isDirectory()) replaceWith(a, b);
      else if (k.isFile() || k.isSymbolicLink()) { fs.rmSync(b, { recursive: true, force: true }); fs.cpSync(a, b, { preserveTimestamps: true, verbatimSymlinks: true }); }
    }
  };
  const fine = (n: N): boolean => has(n) && s[n].online && shared(n);
  const keepProfile = async (n: N): Promise<void> => {
    if (!fine(n)) return;
    await settleSome(2); await world.stop(n);
    const to = path.join(base, `kept-${n}-${at}`);
    profile(n).forEach((dir, i) => replaceWith(dir, path.join(to, String(i))));
    kept[n] = { folder: s[n].folder!, at: to };
    s[n].dev = await boot(n, s[n].home); await answer(s[n].dev.svc.reconcileSyncedProjects());
  };
  const oldProfile = async (who: N[]): Promise<void> => {
    const back = who.filter((n) => fine(n) && kept[n]?.folder === s[n].folder);
    const others = NAMES.filter(fine);
    if (!back.length || others.length < 2) return;
    const equal = (): boolean => new Set(others.map((n) => snapshot(s[n].folder!))).size <= 1;
    // (only from a settled state: what was never sent from the computer being put back is gone by the person's own hand)
    await settleSome(8);
    if (!equal()) return;
    for (const n of back) await world.stop(n);
    for (const n of back) profile(n).forEach((dir, i) => replaceWith(path.join(kept[n]!.at, String(i)), dir));
    for (const n of back) { s[n].dev = await boot(n, s[n].home); await answer(s[n].dev.svc.reconcileSyncedProjects()); }
    if (back.length === others.length) {   // every holder put back: the newer work is nowhere, by the person's own hand
      const there = new Set(others.flatMap((n) => walk(s[n].folder!).flatMap((g) => read(s[n].folder!, g))));
      for (const t of written) if (!there.has(t)) removed.add(t);
    }
    // nothing else is restarted: the others must notice by what the old copy says
    for (let i = 0; i < 6 && !equal(); i++) await settleSome(4);
    if (equal()) { await settleSome(2); await fewMinutes(others); for (const n of others) { const w = s[n].dev.svc.waitingProjects(); if (w.length && !(await onlyStoppedHaveIt(n))) breaks('same-files-still-waiting', `${n}: ${JSON.stringify(w)}`); } }
    if (!equal()) breaks('old-profile-never-caught-up', `${back.join('+')} put back: ${others.map((n) => `${n} ${walk(s[n].folder!).join(' ')}`).join(' / ')}`);
  };

  for (const st of resumed ? [] : steps) {
    if (st.k === 'outside') continue;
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
        if (outside || !x.folder || x.away || x.stopped) break;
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
      case 'keep-profile': await keepProfile(n); break;
      case 'old-profile': await oldProfile(st.n % 4 === 0 && st.e !== n ? [n, st.e!] : [n]); break;
      case 'offline': x.online = false; save(); x.dev.carrier.setOnline(false); break;
      case 'online': x.online = true; x.dev.carrier.setOnline(true); await settleSome(2); break;
      case 'restart':
        // half of them in the middle of a round of saving and sending
        if (st.n % 2 && has(n)) { void x.dev.svc.sharedProject(x.folder!)?.pump().catch(() => undefined /* benign: killed under it */); await world.elapse(st.n % 3 * 50, 50); }
        await restart(n); break;
      case 'away': if (x.folder && !x.away) { x.away = true; save(); fs.renameSync(x.folder, `${x.folder}.away`); if (st.n % 2) await restart(n); } break;
      case 'back': if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      case 'stop':
        if (!x.folder || x.stopped || x.removedHere || x.away) break;
        if (inProjects(n)) {
          x.stopped = x.folder; x.presses++; save();
          await keepingFiles(n, 'stop', async () => { await setProjectStopped(personal(n), path.basename(x.folder!), 'r'); await reconcile(n); });
        } else if (shared(n)) {
          x.stopped = x.folder; stoppedAll = true; stopper = { n, sent: x.online }; for (const m of NAMES) s[m].presses++; save();
          await keepingFiles(n, 'stop', () => answer(x.dev.svc.stopFolder(x.folder!, true)));
          await settleSome(3);
        }
        break;
      case 'remove-here':
        if (inProjects(n) || !x.folder || x.removedHere || x.away || !shared(n)) break;
        x.removedHere = true; x.presses++; save();
        await keepingFiles(n, 'remove', async () => { await answer(x.dev.svc.stopFolder(x.folder!, false)); removeFolder(x.folder!, listFile(n)); });
        break;
      case 'add-again': if (x.removedHere && !x.away && x.folder && !listed(n, x.folder)) { addFolder(x.folder, undefined, listFile(n)); await reconcile(n); } break;
      case 'turn-on':
        if (!outside || !x.folder || x.away || !(x.removedHere || x.stopped)) break;
        if (!listed(n, x.folder)) addFolder(x.folder, undefined, listFile(n));
        // (a stop for every computer stands: the next look takes it off again)
        { const was = x.removedHere; x.removedHere = false; const wasStopped = x.stopped; x.stopped = null;
          const ok = await answer(x.dev.svc.shareFolder(x.folder, { chosen: true }).then(() => true));
          if (!ok) { x.removedHere = was; x.stopped = wasStopped; }
          // (switching it on can set a second history aside when the Stop is heard again, whenever that is)
          if (stoppedAll) x.presses++;
          // WHY not checked while the Stop never left the computer it was pressed on: no other can know of it yet. That it holds once everyone is back is checked at the end.
          const knows = !stopper || stopper.n === n || (x.online && (stopper.sent || s[stopper.n].online));
          if (stoppedAll && knows) { await reconcile(n); if (shared(n)) breaks('stop-undone', `${n} switched on a project stopped for every computer, and the next look left it on`); x.stopped = x.folder; } }
        save(); break;
      case 'move-into': {
        if (!outside || !x.folder || x.movedIn || x.away || !(x.removedHere || x.stopped)) break;
        const to = path.join(x.home, 'YouCoded', 'Projects', path.basename(x.folder));
        if (fs.existsSync(to)) break;
        fs.mkdirSync(path.dirname(to), { recursive: true }); removeFolder(x.folder, listFile(n));
        x.was = x.folder; x.folder = to; x.movedIn = true; if (x.stopped) x.stopped = to; save(); fs.renameSync(x.was, to);
        if (st.n % 2) await restart(n); else await reconcile(n);
        break;
      }
      // a chat moved back to the computer where its folder was removed: "Enable sync" or "Continue without"
      case 'enable': {
        const from = NAMES.find((m) => m !== n && has(m) && s[m].online);
        if (!x.removedHere || !x.folder || x.away || !x.online || !from || stoppedAll) break;
        const chat = await startChat(from); await settleSome(2);
        const row = (await x.dev.svc.chats()).find((c) => c.chatId === chat);
        if (!row?.project) break;
        if (await x.dev.svc.projectIsHereFor(row.project)) breaks('removed-folder-not-asked', `${n} removed its folder, and a chat moved back is not asked about syncing it`);
        if (st.n % 2) break;   // "Continue without"
        const facts = await answer(x.dev.svc.fetchProjectFacts(chat));
        if (!facts?.ok) { trace?.(`    facts: ${JSON.stringify(facts)}`); break; }
        const events: FetchEvent[] = []; const off = x.dev.svc.onFetchEvent((e) => events.push(e));
        const left = x.folder;
        x.removedHere = false; x.folder = facts.facts.destination; save();
        const went = await answer(x.dev.svc.fetchProject(chat, facts.facts.existing ? 'combine' : undefined));
        if (went?.ok) await world.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 600_000, 500);
        off();
        if (!went?.ok || events.some((e) => e.type === 'failed')) { trace?.(`    enable failed: ${JSON.stringify(went)} ${JSON.stringify(events.at(-1))}`); if (!shared(n)) x.removedHere = true; }
        // moved by hand since it was removed, the folder can be somewhere else than where the copy lands: what was typed there stays there, on this computer only
        if (x.folder !== left && fs.existsSync(left)) { strays.push(left); const got = new Set(walk(x.folder).flatMap((g) => read(x.folder!, g))); walk(left).flatMap((g) => read(left, g)).forEach((t) => { if (!got.has(t)) removed.add(t); }); }
        save(); break;
      }
      case 'damage': {
        // the project's hidden history, a third of the time: contents removed, the index garbled, or the branch slipped back to an earlier version
        const hist = x.folder && !x.away ? path.join(x.folder, '.youcoded', 'sync.git') : null;
        if (hist && st.n % 3 === 0 && fs.existsSync(path.join(hist, 'HEAD'))) {
          const how = Math.floor(st.n / 3) % 3;
          trace?.(`    damaged history: ${['objects', 'index', 'slipped back'][how]}`);
          if (how === 0) { fs.rmSync(path.join(hist, 'objects'), { recursive: true, force: true }); fs.mkdirSync(path.join(hist, 'objects')); }
          else if (how === 1) fs.writeFileSync(path.join(hist, 'index'), 'garbage');
          else {
            const git = (...args: string[]): string => execFileSync('git', args, { env: { PATH: env.PATH!, GIT_DIR: hist, GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' }).trim();
            try { const older = git('rev-list', 'main').split('\n'); if (older.length > 1) git('update-ref', 'refs/heads/main', older[1 + (st.n % (older.length - 1))]); } catch { /* benign: nothing to slip back to */ }
          }
          await restart(n); break;
        }
        const mesh = path.join(world.dirs[n], 'mesh');
        const under = (d: string): string[] => { try { return fs.readdirSync(d).map((f) => path.join(d, f)); } catch { return []; } };
        const targets = [...under(path.join(mesh, 'files', 'stopped')), ...under(path.join(personal(n), 'ProjectSync')).filter((f) => f.endsWith('.json')), ...under(mesh).filter((f) => /mesh-settings\.json/.test(f))];
        if (!targets.length) break;
        const target = targets[st.n % targets.length];
        trace?.(`    damaged: ${path.relative(base, target)}`);
        fs.writeFileSync(target, 'not json{');
        // half the time the second copy of a record is lost with it
        if (st.n % 2 && fs.existsSync(`${target}.good`)) fs.writeFileSync(`${target}.good`, 'not json{');
        await restart(n); break;
      }
      // a stopped folder renamed by hand stays stopped (only a person's Enable sync switches a project on: project-sync-again.test.ts)
      case 'again': if (inProjects(n) && x.stopped && x.folder && !x.away && !stoppedAll && !x.movedIn) { const to = `${x.folder} again`; if (!fs.existsSync(to)) { x.was = x.folder; x.folder = to; x.stopped = to; save(); fs.renameSync(x.was, to); await answer(x.dev.svc.reconcileSyncedProjects()); } } break;
      // the person renames the project folder; the app's own project list follows, as Projects does
      case 'move-folder': if (!outside && x.folder && !x.away && !x.stopped) { const to = `${x.folder} v2`; if (!fs.existsSync(to)) { x.was = x.folder; x.folder = to; save(); fs.renameSync(x.was, to); if (st.n % 2) await restart(n); else await answer(x.dev.svc.reconcileSyncedProjects()); } } break;
      case 'chat': if (has(n)) await startChat(n); break;
      case 'remove': {
        const by = st.e!;
        if (by !== n && n !== 'A' && !s[by].removed && s[by].online) { await answer(s[by].dev.svc.removeDevice(x.dev.svc.status().deviceId)); x.removed = true; save(); await settleSome(3); }
        break;
      }
      case 'copy': {
        const from = st.e!;
        if (x.folder || from === n || !has(from) || !shared(from) || !s[from].online || !x.online) break;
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
    promises(describeStep(st)); save();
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
    const x = s[n];
    // (a removed computer's folder too: what was typed there is still looked for at the end)
    if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; }
    if (x.removed) continue;
    x.online = true; x.dev.carrier.setOnline(true);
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

  // a large file whose transfer was cut off (its sender stopped or left) shows as not here yet and is asked for again after 30 s of real time, which the test's clock does not move
  const coming = async (): Promise<boolean> => (await Promise.all(synced.map(async (n) => s[n].dev.svc.sharedProject(s[n].folder!)?.largeWanted()))).some((w) => !!w?.length);
  const t0 = Date.now();
  while (Date.now() - t0 < 150_000 && await coming()) { await settleSome(1); await new Promise((next) => setTimeout(next, 1_000)); }
  for (const n of NAMES) await reconcile(n);
  promises('everyone is back');
  for (const n of NAMES) {
    const x = s[n]; if (x.removed || !x.folder) continue;
    const ids = idsOf(n);
    if ((x.stopped || x.removedHere || stoppedAll) && (ids.includes(x.folder) || shared(n))) breaks('stopped-came-back', `${n}: a person stopped or removed it, and it is listed again`);
    if (has(n) && !ids.includes(x.folder)) breaks('left-the-list', `${n} never pressed Stop; its list is ${JSON.stringify(ids)}, its folder ${x.folder}`);
    const aside = (): number => (fs.existsSync(path.join(x.folder!, '.youcoded')) ? fs.readdirSync(path.join(x.folder!, '.youcoded')).filter((f) => f.startsWith('sync-stopped-')).length : 0);
    const had = aside();
    if (had > x.presses) breaks('histories-pile-up', `${n} has ${had} set-aside histories after ${x.presses} presses`);
    for (let i = 0; i < 2; i++) { world.clock.jump(5_000); await reconcile(n); }
    if (aside() !== had) breaks('histories-pile-up', `${n}: looking again set another history aside (${had} -> ${aside()})`);
  }
  const rows = await Promise.all(synced.map(async (n) => ({ n, shot: snapshot(s[n].folder!), says: (await s[n].dev.svc.projectAttention()).flatMap((p) => p.attention.map((a) => a.reason)) })));
  if (new Set(rows.map((r) => r.shot)).size > 1) {
    const shown = rows.map((r) => `${r.n}[${r.says.join(',') || 'says nothing'}] ${walk(s[r.n].folder!).join(' ')}`).join(' / ');
    // WHY so much: this shows only under load, and a replay that passes says nothing about the run that failed
    const state = async (at: string): Promise<string> => `${at}: ${(await Promise.all(synced.map(async (n) => {
      const p = s[n].dev.svc.sharedProject(s[n].folder!)!; const st = await p.status(); const short = (k: string): string => k.slice(0, 7);
      const q = p as unknown as { state: Record<string, unknown>; behind: string[]; lackingPeers: Set<string>; tookIn: Map<string, string>; out: Map<string, { stopped: boolean; lastMove: number; head: string }>; sgit: { run(a: string[], o?: { ok: boolean }): Promise<{ out: string; code: number }> } };
      const tree = st.head ? (await q.sgit.run(['ls-tree', '--name-only', st.head])).out.split('\n').filter((f) => f.startsWith('last-')).join(' ') : '';
      return `${n}=${short(s[n].dev.svc.status().deviceId)} online=${s[n].online} head=${st.head && short(st.head)} inHead=[${tree}] peers=${JSON.stringify(Object.entries(st.peers).map(([k, v]) => [short(k), short(v)]))} took=${JSON.stringify([...q.tookIn].map(([k, v]) => [short(k), short(v)]))} behind=${JSON.stringify(q.behind.map(short))} sending=${JSON.stringify([...q.out].map(([k, t]) => [short(k), short(t.head), t.stopped]))} held=${JSON.stringify(q.state.held ?? {})} leftOut=${JSON.stringify(q.state.leftOut ?? [])} kept=${JSON.stringify(q.state.kept ?? null)} rejoin=${q.state.rejoin ?? false}/${q.state.rejoined ?? false} rejoiningPeers=${JSON.stringify((p as unknown as { activeRejoiningPeers(): string[] }).activeRejoiningPeers().map(short))} against=${JSON.stringify(await Promise.all(Object.values(st.peers).map(async (t) => [short(t), (await q.sgit.run(['cat-file', '-e', t], { ok: true })).code === 0 ? `have,ancestorOfHead=${(await q.sgit.run(['merge-base', '--is-ancestor', t, st.head!], { ok: true })).code === 0}` : 'lack'])))} log=${JSON.stringify(world.logs.filter((l) => l.startsWith(`${n} files`)).slice(-12))} diverged=${JSON.stringify(Object.keys(st.diverged).map(short))} files=${walk(s[n].folder!).join(' ')}`;
    }))).join(' | ')}`;
    const atEnd = await state('at the end');
    for (let i = 0; i < 10; i++) { await world.elapse(60_000, 5_000); await settleSome(2); }
    const later = new Set(synced.map((n) => snapshot(s[n].folder!))).size <= 1;
    breaks(rows.some((r) => r.says.length) ? 'not-equal' : 'not-equal-and-silent', `${shown}\n  ${atEnd}\n  ten more minutes: ${later ? 'THEY AGREE (the test gave up too early)' : `still different. ${await state('then')}`}`);
  }
  // a line a person typed and did not delete is somewhere: in a synced folder once they agree, else still on the disk of whoever typed it
  const anywhere = new Set([...NAMES.map((n) => s[n].folder), ...strays].flatMap((f) => (f && fs.existsSync(f) ? walk(f).flatMap((g) => read(f, g)) : [])));
  for (const t of written) if (!removed.has(t) && !anywhere.has(t)) breaks('line-lost', `${t} is on no computer`);
  for (const r of rows) for (const t of written) {
    // (typed on a computer that syncs now, so it has had every chance to travel)
    if (!removed.has(t) && synced.includes(t[0] as N) && !r.shot.includes(`${t}\n`) && new Set(rows.map((y) => y.shot)).size === 1) breaks('line-not-everywhere', `${t} is missing on ${r.n}`);
  }
  // (what each computer holds and was last told, printed with a failure that only shows under load)
  const versions = async (): Promise<string> => (await Promise.all(synced.map(async (n) => { const p = s[n].dev.svc.sharedProject(s[n].folder!)!; const st = await p.status(); const q = p as unknown as { tookIn: Map<string, string>; behind: string[] }; return `${n}=${s[n].dev.svc.status().deviceId.slice(0, 6)} head ${st.head?.slice(0, 7)} told ${JSON.stringify(Object.entries(st.peers).map(([k, v]) => [k.slice(0, 6), v.slice(0, 7)]))} took ${JSON.stringify([...q.tookIn].map(([k, v]) => [k.slice(0, 6), v.slice(0, 7)]))} waits ${JSON.stringify(q.behind.map((k) => k.slice(0, 6)))}`; }))).join(' | ');
  // the same files everywhere: nobody is shown as waiting, not even for a computer that no longer keeps the project
  if (new Set(rows.map((r) => r.shot)).size === 1) await fewMinutes(synced);
  if (new Set(rows.map((r) => r.shot)).size === 1) for (const n of synced) { const w = s[n].dev.svc.waitingProjects(); if (w.length && !(await onlyStoppedHaveIt(n))) breaks('same-files-still-waiting', `${n}: ${JSON.stringify(w)} ${await versions()}`); }
  for (const { chat, on } of chats) for (const n of synced) {
    const row = (await s[n].dev.svc.chats()).find((c) => c.chatId === chat);
    if (!row?.project) continue;
    const at = await s[n].dev.svc.localProjectFolder(row.project);
    if (at !== s[n].folder) breaks(n === on ? 'chat-lost-own-project' : 'chat-cannot-find-project', `a chat started on ${on} means ${at} on ${n}, which keeps the project in ${s[n].folder}`);
  }
  if (env.MESH_PSIM_MIXED) { trace?.(`newer-build fields written: ${newer.wrote}`); if (!newer.wrote) breaks('mixed-not-exercised', 'no entry got a newer field'); newer.ids.clear(); newer.wrote = 0; }
  await world.stopAll(); W = null;
  return broken;
}

const before: Step[] = [{ k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'keep-profile', d: 'A', n: 0 }, { k: 'keep-profile', d: 'B', n: 0 }, { k: 'add', d: 'A', n: 1 }, { k: 'add', d: 'B', n: 2 }, { k: 'settle', d: 'A', n: 0 }];
const putBack = (d: N, both?: N): Step => (both ? { k: 'old-profile', d, e: both, n: 0 } : { k: 'old-profile', d, n: 1 });

const KEPT: Record<string, Step[]> = {
  'one computer removes the folder, the other goes on working': [{ k: 'outside', d: 'A', n: 0 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'remove-here', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 1 }, { k: 'settle', d: 'A', n: 0 }],
  'an old copy of the first computer put back': [...before, putBack('A')],
  'an old copy of the second computer put back': [...before, putBack('B')],
  'old copies put back, first then second': [...before, putBack('A'), putBack('B')],
  'old copies put back, second then first': [...before, putBack('B'), putBack('A')],
  'old copies put back on both at once, then more work': [...before, putBack('A', 'B'), { k: 'add', d: 'A', n: 3 }, { k: 'settle', d: 'A', n: 0 }],
  'copied, edited on both sides while apart, restarted, renamed, stopped and on again': [
    { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'offline', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 1 }, { k: 'edit', d: 'B', n: 2 }, { k: 'restart', d: 'B', n: 0 }, { k: 'online', d: 'B', n: 0 }, { k: 'settle', d: 'A', n: 0 },
    { k: 'move-folder', d: 'B', n: 1 }, { k: 'add', d: 'B', n: 1 }, { k: 'stop', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 3 }, { k: 'restart', d: 'B', n: 0 }, { k: 'again', d: 'B', n: 0 },
  ],
  'a device removed, changing files while it is out, and paired again': [
    { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'remove', d: 'B', e: 'A', n: 0 }, { k: 'edit', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }, { k: 'pair-again', d: 'B', n: 0 }, { k: 'settle', d: 'A', n: 0 },
  ],
  'outside Projects: removed on one computer, added again, switched on again': [
    { k: 'outside', d: 'A', n: 0 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'remove-here', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 1 }, { k: 'add-again', d: 'B', n: 0 }, { k: 'restart', d: 'B', n: 0 }, { k: 'enable', d: 'B', n: 1 }, { k: 'turn-on', d: 'B', n: 0 }, { k: 'settle', d: 'A', n: 0 },
  ],
  'outside Projects: stopped for every computer, then moved into Projects by hand and switched on': [
    { k: 'outside', d: 'A', n: 0 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'offline', d: 'B', n: 0 }, { k: 'stop', d: 'A', n: 0 }, { k: 'edit', d: 'B', n: 1 }, { k: 'online', d: 'B', n: 0 }, { k: 'move-into', d: 'B', n: 1 }, { k: 'turn-on', d: 'B', n: 0 }, { k: 'restart', d: 'B', n: 0 },
  ],
  "stopped by name, then that computer's stop record is damaged: it stays stopped": [{ k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'stop', d: 'B', n: 0 }, { k: 'damage', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }],
  "removed on one computer, moved into Projects, then that computer's note of the removal is damaged: it stays removed": [{ k: 'outside', d: 'A', n: 0 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'remove-here', d: 'B', n: 0 }, { k: 'move-into', d: 'B', n: 0 }, { k: 'damage', d: 'B', n: 0 }, { k: 'edit', d: 'A', n: 1 }],
  'a big file, the folder copied to a new place while the app was closed, then restarts': [{ k: 'big', d: 'A', n: 1 }, { k: 'copy', d: 'B', e: 'A', n: 0 }, { k: 'settle', d: 'A', n: 0 }, { k: 'restart', d: 'B', n: 0 }, { k: 'edit', d: 'B', n: 1 }, { k: 'copy-folder', d: 'B', n: 1 }, { k: 'edit', d: 'B', n: 1 }, { k: 'edit', d: 'A', n: 2 }],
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
