// T4 against the REAL GitTransport (design 9 / Phase 4 acceptance): random schedules of edits on 2 to 5 devices over a network that reorders,
// delays and duplicates, with clocks skewed by up to a month, a rogue device with unrelated history and tips that never arrive. After writing
// stops everything must settle with the SAME head and the SAME bytes everywhere, no user line lost, no version under two names, a bounded commit
// count, and bad tips merged nothing. Ported from docs/active/prototypes/2026-11-14-mesh-phase0/T4/fuzz.mjs.
//
// How many schedules run: MESH_T4_N (default 2 per device count here, so the suite stays quick; the Phase 0 campaign ran 1,000 / 300 / 200).
// A longer campaign: MESH_T4_N=100 MESH_T4_SEED0=1 npx vitest run tests/mesh/files/convergence.test.ts
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { FilesWorld, listFiles, rng } from './world';
import { tmp } from '../helpers';
import { Evil } from './evil';

const N = Number(process.env.MESH_T4_N ?? 2);
const SEED0 = Number(process.env.MESH_T4_SEED0 ?? 1);
const POOL = ['a.txt', 'b.txt', 'c.md', 'd', 'docs/e.txt', 'docs/f.txt', 'd/g.txt', 'x/y/z.txt', 'notes'];
const EVIL_HEX = 'ee'.repeat(16);

type Ctx = { r: ReturnType<typeof rng>; n: number; written: Set<string>; removed: Set<string>; /** the folders shortcuts point to: nothing may ever change in them */ outside: string[] };
const SPOTS = [...POOL, 'd', 'docs', 'x', 'x/y'];
const isLink = (p: string): boolean => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const viaLink = (root: string, f: string): boolean => f.split('/').some((_, i, a) => isLink(path.join(root, ...a.slice(0, i + 1))));
const linksIn = (root: string): string[] => SPOTS.filter((f, i) => SPOTS.indexOf(f) === i && isLink(path.join(root, f)) && !viaLink(root, path.dirname(f) === '.' ? '' : path.dirname(f)));
/** Put a shortcut where a file or folder is (or nothing), or take one away: to the other devices the second is an ordinary deletion of what it replaced. */
function linkOp(w: FilesWorld, name: string, c: Ctx): void {
  const root = w.devs.get(name)!.root; const have = linksIn(root);
  if (have.length && c.r.chance(0.5)) { fs.rmSync(path.join(root, c.r.pick(have))); return; }
  const spot = c.r.pick(SPOTS); const at = path.join(root, spot);
  if (viaLink(root, spot)) return;
  try {
    for (const f of listFiles(root).filter((x) => x === spot || x.startsWith(`${spot}/`))) if (!isLink(path.join(root, f))) fs.readFileSync(path.join(root, f), 'utf8').split('\n').forEach((t) => c.removed.add(t));
    fs.rmSync(at, { recursive: true, force: true });
    const out = tmp('fuzz-out-'); fs.writeFileSync(path.join(out, 'sentinel'), 'sentinel\n'); c.outside.push(out);
    fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(out, at);
  } catch { /* a file stands where a folder is needed: skip */ }
}
/** One random user action on one device. Every line is a unique token, so a lost line can be detected. */
function userOp(w: FilesWorld, name: string, c: Ctx): void {
  const root = w.devs.get(name)!.root; const files = listFiles(root).filter((f) => !viaLink(root, f)); const { r } = c;
  const tok = (): string => `${name}${c.n++}`;
  const write = (f: string, lines: string[]): void => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, lines.map((l) => `${l}\n`).join('')); };
  const read = (f: string): string[] => fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter((x) => x !== '');
  const tidy = (f: string): void => { let dir = path.dirname(path.join(root, f)); while (dir !== root && fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); dir = path.dirname(dir); } };
  const x = r();
  try {
    if (x < 0.22 || !files.length) {
      const f = r.pick(POOL); const block = [tok(), tok(), tok(), tok()];
      if (viaLink(root, f)) return;
      if (files.includes(f)) { const ls = read(f); ls.splice(r.int(ls.length + 1), 0, block[0]); write(f, ls); c.written.add(block[0]); } else { write(f, block); block.forEach((t) => c.written.add(t)); }
    } else if (x < 0.45) { const f = r.pick(files); const ls = read(f); const t = tok(); c.written.add(t); ls.splice(r.int(ls.length + 1), 0, t); write(f, ls); }
    else if (x < 0.75) { const f = r.pick(files); const ls = read(f); if (!ls.length) return; const i = r.int(ls.length); c.removed.add(ls[i]); const t = tok(); c.written.add(t); ls[i] = t; write(f, ls); }
    else if (x < 0.82) { const f = r.pick(files); const ls = read(f); if (!ls.length) return; const i = r.int(ls.length); c.removed.add(ls[i]); ls.splice(i, 1); write(f, ls); }
    else if (x < 0.90) { const f = r.pick(files); read(f).forEach((t) => c.removed.add(t)); fs.rmSync(path.join(root, f)); tidy(f); }
    else { const f = r.pick(files); const t = r.pick(POOL.filter((p) => !files.includes(p))); if (!t || viaLink(root, t)) return; fs.mkdirSync(path.dirname(path.join(root, t)), { recursive: true }); fs.renameSync(path.join(root, f), path.join(root, t)); tidy(f); }
  } catch { /* a path blocked by a file or folder of the same name here: skip this action (the prototype did the same) */ }
}

async function schedule(seed: number, nDev: number, shortcuts = false): Promise<string[]> {
  const r = rng(seed); const names = 'ABCDE'.slice(0, nDev).split('');
  const w = new FilesWorld(names, { seed }); await w.all();
  // topology: full, chain or star (devices only send to neighbours)
  const topo = r.pick(['full', 'full', 'chain', 'chain', 'star']);
  for (let i = 0; i < names.length; i++) w.links.set(names[i], new Set(names.filter((_, j) => j !== i && (topo === 'full' || (topo === 'chain' && Math.abs(i - j) === 1) || (topo === 'star' && (i === 0 || j === 0))))));
  const c: Ctx = { r, n: 0, written: new Set(), removed: new Set(), outside: [] };
  const ownCommits = new Map<string, string[]>(names.map((n) => [n, []]));
  const pump = async (n: string): Promise<void> => { const res = await w.devs.get(n)!.project.pump(); if (res.committed) ownCommits.get(n)!.push(res.committed); };
  // initial project on A, then everyone has it
  for (const [f, k] of [['a.txt', 3], ['docs/e.txt', 3], ['b.txt', 2]] as const) { const ls = Array.from({ length: k }, () => `A${c.n++}`); ls.forEach((t) => c.written.add(t)); fs.mkdirSync(path.dirname(path.join(w.devs.get('A')!.root, f)), { recursive: true }); fs.writeFileSync(path.join(w.devs.get('A')!.root, f), ls.map((l) => `${l}\n`).join('')); }
  await pump('A');
  for (let i = 0; i < 40 && !(await w.heads()).every((h, _, a) => h === a[0]); i++) await w.step();
  // a rogue device with an unrelated root, and tips that name nothing anyone holds
  const rogue = r.chance(0.3) ? new Evil(EVIL_HEX) : null; const rogueToks = new Set<string>();
  if (rogue) { rogue.commit([{ path: 'a.txt', content: 'ROGUE1\nROGUE2\n' }]); rogueToks.add('ROGUE1'); rogueToks.add('ROGUE2'); }
  const writeTicks = 4 + r.int(8); const pOp = r.pick([0.4, 0.7, 1.0]);
  const net = { pDeliver: r.pick([0.5, 0.8]), pDropLive: r.pick([0, 0.2]), pDup: r.pick([0, 0.2]) };
  for (let t = 0; t < writeTicks; t++) {
    for (const n of names) if (r.chance(pOp)) userOp(w, n, c);
    if (shortcuts) for (const n of names) if (r.chance(0.35)) linkOp(w, n, c);
    if (rogue && r.chance(0.3)) await rogue.send(w.devs.get(r.pick(names))!, rogue.bundle());
    w.tick++; await w.deliver(net);
    for (const n of names) await pump(n);
  }
  if (shortcuts) {
    // settle with the shortcuts standing, then take them all away: everything that waited must arrive
    await w.quiesce({ cap: 40 });
    for (const n of names) for (const f of linksIn(w.devs.get(n)!.root)) fs.rmSync(path.join(w.devs.get(n)!.root, f), { force: true });
  }
  const settled = await w.quiesce({ cap: 80, net: { pDeliver: 1, pDropLive: 0, pDup: net.pDup } });
  const fails: string[] = [];
  for (const out of c.outside) if (fs.readdirSync(out).join() !== 'sentinel' || fs.readFileSync(path.join(out, 'sentinel'), 'utf8') !== 'sentinel\n') fails.push(`something was written or removed through a shortcut: ${fs.readdirSync(out).join()}`);
  if (settled === null) fails.push('never settled within cap');
  const heads = await w.heads();
  if (!heads.every((h) => h === heads[0])) fails.push(`heads differ: ${heads.map((h) => h?.slice(0, 7)).join(',')}`);
  for (const n of names) { const m = w.devs.get(n)!.events.find((e) => e.type === 'folder-mismatch'); if (m && m.type === 'folder-mismatch') fails.push(`${n}: the post-apply folder check reported ${m.paths.slice(0, 3).join(', ')}`); }
  const sig = (n: string): string => JSON.stringify(listFiles(w.devs.get(n)!.root).map((f) => [f, createHash('sha1').update(fs.readFileSync(path.join(w.devs.get(n)!.root, f))).digest('hex')]));
  if (!names.every((n) => sig(n) === sig('A'))) {
    fails.push('work folders differ on disk');
    for (const n of names.slice(1)) { const a = new Map(JSON.parse(sig('A')) as Array<[string, string]>); const b = new Map(JSON.parse(sig(n)) as Array<[string, string]>); for (const f of new Set([...a.keys(), ...b.keys()])) if (a.get(f) !== b.get(f)) fails.push(`  ${n} differs from A at ${f}: A ${a.has(f) ? 'has' : 'lacks'}, ${n} ${b.has(f) ? 'has' : 'lacks'}; in history of head: ${(() => { try { return w.git('A', ['cat-file', '-t', `HEAD:${f}`]); } catch { return 'no'; } })()}`); }
  }
  for (const n of names) { const st = w.git(n, ['status', '--porcelain']).trim(); if (st) fails.push(`${n}: folder differs from head: ${st.split('\n')[0]}`); }
  const list = (n: string): string[] => w.git(n, ['rev-list', '--count', 'HEAD', '--no-merges']).split('\n');
  void list;
  const userCommits = [...ownCommits.values()].reduce((a, b) => a + b.length, 0);
  const merges = Number(w.git('A', ['rev-list', '--count', '--merges', 'HEAD']));
  if (merges > nDev * Math.max(1, userCommits)) fails.push(`merge commits ${merges} exceed ${nDev} x user commits ${userCommits}`);
  for (const n of names) for (const cm of ownCommits.get(n)!) { try { w.git('A', ['merge-base', '--is-ancestor', cm, 'HEAD']); } catch { fails.push(`${n}'s commit ${cm.slice(0, 7)} is not in the final history`); break; } }
  const final = listFiles(w.devs.get('A')!.root); const present = new Set<string>();
  for (const f of final) for (const t of fs.readFileSync(path.join(w.devs.get('A')!.root, f), 'utf8').split('\n')) if (t) present.add(t);
  // hidden duplicate copies are in history, not on disk: a token counts as kept if it is anywhere in the final history's tree
  const inHistory = new Set<string>();
  for (const f of w.git('A', ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean)) for (const t of w.git('A', ['show', `HEAD:${f}`]).split('\n')) if (t) inHistory.add(t);
  const lost = [...c.written].filter((t) => !present.has(t) && !inHistory.has(t) && !c.removed.has(t));
  if (lost.length) fails.push(`lost ${lost.length} lines never removed by a user: ${lost.slice(0, 4).join(',')}`);
  const byKey = new Map<string, string[]>();
  for (const f of final) { const k = `${f.replace(/( \(from [^()]*\))+(?=(\.[^./]*)?$)/, '')}#${createHash('sha1').update(fs.readFileSync(path.join(w.devs.get('A')!.root, f))).digest('hex')}`; (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(f); }
  for (const [, ns] of byKey) if (ns.length > 1) fails.push(`same version kept under two names: ${ns.join(' | ')}`);
  if ([...rogueToks].some((t) => present.has(t))) fails.push('rogue content was merged');
  if (fails.length) { // what a person debugging a failed seed needs, on one screen
    fails.push(`topology ${topo}, rogue ${!!rogue}`);
    const ok = (n: string, args: string[]): string => { try { return w.git(n, args); } catch (e) { return 'ERR'; } };
    for (const a of names) for (const b of names) if (a < b && heads[names.indexOf(a)] !== heads[names.indexOf(b)]) {
      const ha = heads[names.indexOf(a)]!; const hb = heads[names.indexOf(b)]!;
      fails.push(`${a}(${ha.slice(0, 7)}) vs ${b}(${hb.slice(0, 7)}): on ${a} has ${b}'s head: ${ok(a, ['cat-file', '-t', hb])}; ${a} head covers? unmerged-user-commits ${a}->${b}: ${ok(a, ['rev-list', '--no-merges', '--count', ha, `^${hb}`])} ${b}->${a}: ${ok(a, ['rev-list', '--no-merges', '--count', hb, `^${ha}`])}; counts ${ok(a, ['rev-list', '--count', ha])}/${ok(a, ['rev-list', '--count', hb])}; mr refs on ${a}: ${ok(a, ['--git-dir=' + path.join(w.devs.get(a)!.root, '.youcoded', 'mesh-remote.git'), 'for-each-ref', '--format=%(refname):%(objectname)'] ).replace(/\n/g, ' ')}`);
    }
    for (const n of names) { const mf = path.join(w.devs.get(n)!.root, '.youcoded', 'mesh-files'); const ls = (x: string): string => { try { return fs.readdirSync(path.join(mf, x)).join(','); } catch { return '-'; } }; fails.push(`${n} stats ${JSON.stringify(w.devs.get(n)!.project.stats)} parked[${ls('parked')}] in[${ls('in')}] mr ${ok(n, ['--git-dir=' + path.join(w.devs.get(n)!.root, '.youcoded', 'mesh-remote.git'), 'for-each-ref', '--format=%(refname:short):%(objectname:short)']).replace(/\n/g, ' ')} queue ${w.queue.length} log ${w.devs.get(n)!.log.filter((l) => /could not|rejected/.test(l)).slice(-2).join(';')}`); }
    for (const n of names) { const d = w.devs.get(n)!; const st = await d.project.status(); fails.push(`${n}: head ${st.head?.slice(0, 7)} events [${[...new Set(d.events.map((e) => e.type))].join(',')}] refused ${Object.keys(st.refused).length} diverged ${Object.keys(st.diverged).length} peers ${JSON.stringify(Object.fromEntries(Object.entries(st.peers).map(([k, v]) => [w.names.find((x) => w.hexOf(x) === k) ?? 'rogue', v.slice(0, 7)])))}`); }
  }
  return fails;
}

for (const nDev of [2, 3, 4]) {
  describe(`T4 on the real transport: ${nDev} devices`, () => {
    const n = nDev === 4 ? Math.max(1, Math.floor(N / 2)) : N;
    for (let i = 0; i < n; i++) {
      const seed = SEED0 + i + nDev * 1000;
      it(`schedule ${seed}`, async () => { const fails = await schedule(seed, nDev); expect(fails, `seed ${seed}`).toEqual([]); }, 900_000);
    }
  });
}
describe('T4 with shortcuts appearing and disappearing', () => {
  for (const nDev of [2, 3]) for (let i = 0; i < N; i++) {
    const seed = SEED0 + i + nDev * 1000 + 500;
    it(`schedule ${seed} (${nDev} devices)`, async () => { const fails = await schedule(seed, nDev, true); expect(fails, `seed ${seed}`).toEqual([]); }, 900_000);
  }
});
void randomBytes;
