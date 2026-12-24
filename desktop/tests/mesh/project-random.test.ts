// Random sequences on ONE project kept by three computers with different home folders: share, copy, edit, rename, restart, away, Stop, sync again, remove, chats.
// Real services, real git, in-memory relay. A short fixed set runs normally; many with
//   MESH_PSIM_FROM=1000 MESH_PSIM_COUNT=100 npx vitest run tests/mesh/project-random.test.ts      (from desktop/)
// A failure prints its seed, what broke and the steps. MESH_PSIM_SEED=123 replays one. random-moves-sim.ts is the same idea for moving chats.
import crypto from 'node:crypto';
import fs from 'node:fs';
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

interface State { dev: SDev; home: string; folder: string | null; stopped: string | null; away: boolean; online: boolean; removed: boolean }
export type Step = { k: 'big' | 'copy' | 'edit' | 'add' | 'delete' | 'rename' | 'move-folder' | 'restart' | 'away' | 'back' | 'stop' | 'again' | 'offline' | 'online' | 'remove' | 'chat' | 'settle'; d: N; e?: N; n: number };
const KINDS: Array<[Step['k'], number]> = [['edit', 20], ['add', 10], ['delete', 6], ['rename', 6], ['copy', 10], ['chat', 8], ['restart', 9], ['offline', 6], ['online', 8], ['settle', 10], ['away', 3], ['back', 5], ['stop', 4], ['again', 4], ['move-folder', 3], ['remove', 1]];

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
const snapshot = (root: string): string => walk(root).map((f) => `${f}=${fs.readFileSync(path.join(root, f), 'utf8')}`).join('|');

export async function run(steps: Step[], trace?: (l: string) => void): Promise<string[]> {
  const broken: string[] = []; const breaks = (kind: string, detail: string): void => { if (!broken.some((b) => b.startsWith(`${kind}:`))) broken.push(`${kind}: ${detail}`); };
  W = serviceWorld([...NAMES], { files: true });
  const base = tmp('psim-');
  // WHY: one disk, so another computer's folder (named by its chats) would be found here; on real computers it is not. Patched on the class: a start calls it before there is an instance to patch
  vi.spyOn(proto, 'restoreUnlisted').mockImplementation(async function (this: ThisParameterType<Restore>, ...a: unknown[]) {
    const n = NAMES.find((x) => world.dirs[x] === this.o.userData)!; const all = MeshService.prototype.chats;
    this.chats = async () => Promise.all((await all.call(this)).map(async (c) => (c.project && !(await this.localProjectFolder(c.project)).startsWith(path.join(base, n) + path.sep) ? { ...c, project: null } : c)));
    try { await restoreReal.apply(this, a); } finally { delete (this as { chats?: unknown }).chats; }
  });
  const world = W;
  const s = {} as Record<N, State>;
  const lists = (n: N) => async () => { const x = s[n]; const at = x?.folder; return { on: at && !x.stopped ? [at] : [], off: x?.stopped ? [x.stopped] : [], all: at ? [at] : [] }; };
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
    const home = path.join(base, n, ...HOMES[n]); fs.mkdirSync(home, { recursive: true });
    s[n] = { dev: await boot(n, home), home, folder: null, stopped: null, away: false, online: true, removed: false };
  }
  await s.A.dev.svc.createSet(); await world.pair('A', 'B'); await world.pair('A', 'C');
  await world.until(() => NAMES.every((n) => s[n].dev.svc.status().rosterCount >= 4), 'all know all', 120_000, 500);

  /** Every line ever typed, and every line a person themselves removed: the rest must survive. */
  const written = new Set<string>(); const removed = new Set<string>(); let tok = 0;
  const chats: Array<{ chat: string; on: N }> = [];
  s.A.folder = path.join(s.A.home, 'work', `garden ${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(s.A.folder, { recursive: true });
  const write = (root: string, f: string, lines: string[]): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), lines.map((l) => `${l}\n`).join('')); };
  const read = (root: string, f: string): string[] => fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter(Boolean);
  const line = (n: N): string => { const t = `${n}-line-${++tok}`; written.add(t); return t; };
  write(s.A.folder, 'notes.txt', [line('A'), line('A'), line('A')]);
  await s.A.dev.svc.shareFolder(s.A.folder);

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
    const chat = `claude-code:${id}`; chats.push({ chat, on: n });
    await world.elapse(8_000, 1_000);
    return chat;
  };
  const restart = async (n: N): Promise<void> => {
    await world.stop(n);
    s[n].dev = await boot(n, s[n].home);
    if (!s[n].online) s[n].dev.carrier.setOnline(false);
    await answer(s[n].dev.svc.reconcileSyncedProjects());
  };

  for (const st of steps) {
    const n = st.d; const x = s[n];
    if (x.removed) continue;
    trace?.(describeStep(st));
    const files = x.folder && !x.away ? walk(x.folder).filter((f) => f !== 'big.bin') : [];
    const pick = files.length ? files[st.n % files.length] : null;
    switch (st.k) {
      case 'big': if (x.folder) { fs.writeFileSync(path.join(x.folder, 'big.bin'), Buffer.alloc(11 * 1024 * 1024, 7)); await settleSome(2); } break;
      case 'add': if (x.folder && !x.away) write(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`, [...(fs.existsSync(path.join(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`)) ? read(x.folder, `${['', 'docs/', 'two words/'][st.n % 3]}f${st.n % 4}.txt`) : []), line(n)]); break;
      case 'edit': if (pick) { const ls = read(x.folder!, pick); ls.splice(st.n % (ls.length + 1), 0, line(n)); write(x.folder!, pick, ls); } break;
      // (never the last file: an emptied folder is held back on purpose, and says so)
      case 'delete': if (pick && files.length > 1) { read(x.folder!, pick).forEach((t) => removed.add(t)); fs.rmSync(path.join(x.folder!, pick)); } break;
      case 'rename': if (pick) { const to = `renamed-${st.n % 5}.txt`; if (!fs.existsSync(path.join(x.folder!, to))) fs.renameSync(path.join(x.folder!, pick), path.join(x.folder!, to)); } break;
      case 'settle': await settleSome(6); break;
      case 'offline': x.online = false; x.dev.carrier.setOnline(false); break;
      case 'online': x.online = true; x.dev.carrier.setOnline(true); await settleSome(2); break;
      case 'restart':
        // half of them in the middle of a round of saving and sending
        if (st.n % 2 && has(n)) { void x.dev.svc.sharedProject(x.folder!)?.pump().catch(() => undefined /* benign: killed under it */); await world.elapse(st.n % 3 * 50, 50); }
        await restart(n); break;
      case 'away': if (x.folder && !x.away) { fs.renameSync(x.folder, `${x.folder}.away`); x.away = true; if (st.n % 2) await restart(n); } break;
      case 'back': if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      case 'stop': if (x.folder && !x.stopped && !x.away) { x.stopped = x.folder; await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      case 'again': if (x.stopped) { x.stopped = null; await answer(x.dev.svc.reconcileSyncedProjects()); } break;
      // the person renames the project folder; the app's own project list follows, as Projects does
      case 'move-folder': if (x.folder && !x.away && !x.stopped) { const to = `${x.folder} v2`; if (!fs.existsSync(to)) { fs.renameSync(x.folder, to); x.folder = to; if (st.n % 2) await restart(n); else await answer(x.dev.svc.reconcileSyncedProjects()); } } break;
      case 'chat': if (has(n)) await startChat(n); break;
      case 'remove': {
        const by = st.e!;
        if (by !== n && n !== 'A' && !s[by].removed && s[by].online) { await answer(s[by].dev.svc.removeDevice(x.dev.svc.status().deviceId)); x.removed = true; await settleSome(3); }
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
        x.folder = facts.facts.destination;
        const went = await answer(x.dev.svc.fetchProject(chat, facts.facts.existing ? 'combine' : undefined));
        if (went?.ok) await world.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 600_000, 500);
        off();
        if (!went?.ok || events.some((e) => e.type === 'failed')) { trace?.(`    copy failed: ${JSON.stringify(went)} ${JSON.stringify(events.at(-1))}`); if (!fs.existsSync(x.folder) || !idsOf(n).includes(x.folder)) x.folder = null; }
        break;
      }
    }
  }

  // ---- everyone back, everything quiet
  trace?.('--- everyone back');
  for (const n of NAMES) {
    const x = s[n]; if (x.removed) continue;
    x.online = true; x.dev.carrier.setOnline(true);
    if (x.away) { fs.renameSync(`${x.folder}.away`, x.folder!); x.away = false; }
    await restart(n);
  }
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
  const anywhere = new Set(NAMES.flatMap((n) => { const f = s[n].folder; return f && fs.existsSync(f) ? walk(f).flatMap((g) => read(f, g)) : []; }));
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
};

describe('one project on three computers, random steps', () => {
  if (!env.MESH_PSIM_SEED && !env.MESH_PSIM_COUNT) {
    for (const [name, steps] of Object.entries(KEPT)) it(name, async () => { expect(await run(steps, env.TRACE ? (l) => console.log(l) : undefined)).toEqual([]); }, 600_000);
  }
  const seeds = env.MESH_PSIM_SEED ? [Number(env.MESH_PSIM_SEED)] : env.MESH_PSIM_COUNT ? Array.from({ length: Number(env.MESH_PSIM_COUNT) }, (_, i) => Number(env.MESH_PSIM_FROM ?? 0) + i) : [];
  it.runIf(seeds.length)(`${seeds.length} seeded sequences keep every promise`, async () => {
    const say = (l: string): void => { if (env.MESH_PSIM_OUT) fs.appendFileSync(env.MESH_PSIM_OUT, `${l}\n`); else process.stdout.write(`${l}\n`); };
    const failed: string[] = [];
    for (const seed of seeds) {
      const steps = sequence(seed); const t0 = performance.now();
      let out: string[];
      try { out = await run(steps, env.MESH_PSIM_SEED ? say : undefined); }
      catch (e) { out = [`crashed: ${(e as Error).message.split('\n')[0].slice(0, 200)}`]; await W?.stopAll(); W = null; }
      say(`ran ${seed} ${Math.round(performance.now() - t0)}ms ${out.length ? 'FAIL' : 'ok'}`);
      for (const o of out) say(`FAIL ${seed} ${o}`);
      if (out.length) { say(`    steps ${seed}: ${steps.map(describeStep).join(' ; ')}`); failed.push(`${seed} ${out[0]}`); }
      else dropTmp();   // a failed seed's folders stay until the test ends
    }
    expect(failed, failed.join('\n')).toEqual([]);
  }, 24 * 3_600_000);
});
