// Random work on one project by three computers, with the hidden history of one damaged at random moments. One computer has Windows name rules; there are secrets and large files.
// The promises: nothing that nobody deleted is ever removed from a computer that had it, and, while the lists of what both held are intact, what was deleted stays deleted.
// One seed set runs normally; many (from desktop/): DAMAGE_FROM=0 DAMAGE_COUNT=50 npx vitest run tests/mesh/files/damage-random.test.ts. DAMAGE_SHARD=<n> takes seeds n*50..n*50+49.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld, rng } from './world';

const NAMES = ['A', 'B', 'C'];
const BAD = ':';   // a name Windows cannot write
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);

export async function run(seed: number, trace: (l: string) => void = () => undefined): Promise<string[]> {
  const r = rng(seed); const autoLarge = r.chance(0.5);
  const w = new FilesWorld(NAMES, { seed, autoLarge, extra: { largeFileBytes: 4000 } });
  const extra = (n: string) => (n === 'B' ? { windowsNames: true } : {});
  for (const n of NAMES) await w.device(n, extra(n));
  const hidden = (n: string, ...p: string[]): string => path.join(w.devs.get(n)!.root, '.youcoded', ...p);
  const has = (n: string, f: string): boolean => fs.existsSync(path.join(w.devs.get(n)!.root, f));
  /** Which computers a file must stay on once they have had it. */
  const had = new Map<string, Set<string>>();
  const deleted = new Set<string>(); let settled = new Set<string>(); let listDamaged = false; let id = 0;
  // two computers rebuilding at once: a deletion only one of them knows of can be undone by the other (it comes back; nothing is lost)
  const rebuilding = new Set<string>(); let together = false;
  const notes = (): void => { for (const [f, s] of had) for (const n of NAMES) if (!deleted.has(f) && has(n, f)) s.add(n); };
  const large = (f: string): boolean => f.startsWith('large');
  const settle = async (): Promise<boolean> => {
    for (const n of NAMES) w.offline.delete(n);
    // damage nobody has tripped over yet, or a second one in the same run of the app: the person presses "Try again"
    for (const n of NAMES) await w.devs.get(n)!.project.tryAgain().catch(() => undefined);
    const ok = (await w.quiesce({ cap: 300 })) !== null;
    notes();
    if (ok) rebuilding.clear();
    if (ok) settled = new Set([...had.keys()].filter((f) => !deleted.has(f) && !large(f) && NAMES.every((n) => has(n, f) || (n === 'B' && f.includes(BAD)))));
    return ok;
  };
  const make = (n: string): void => {
    const kind = r.pick(['file', 'file', 'file', 'file', 'sub', 'bad', 'large', 'secret']);
    if (kind === 'secret') { w.write(n, '.env', `KEY=${n}${++id}\n`); return; }   // never travels; nothing is claimed of it
    if (kind === 'bad' && n === 'B') return;
    const f = kind === 'bad' ? `time ${++id}${BAD}30.txt` : kind === 'large' ? `large-${++id}.bin` : kind === 'sub' ? `d${r.int(3)}/f${++id}.txt` : `f${++id}.txt`;
    w.write(n, f, kind === 'large' ? crypto.randomBytes(5000).toString('base64') : `${f} of ${n}\n`.repeat(1 + r.int(30)));
    had.set(f, new Set([n])); trace(`  ${n} writes ${f}`);
  };
  const damage = async (n: string): Promise<void> => {
    const how = r.pick(['garbled', 'objects', 'index', 'garbled', 'objects', 'list-gone', 'list-half', 'older', 'older']);
    trace(`  damage ${n}: ${how}`);
    rebuilding.add(n); if (rebuilding.size > 1) together = true;
    if (how === 'garbled') {
      try { w.git(n, ['repack', '-adq']); w.git(n, ['prune-packed']); } catch { return; /* benign: already damaged, or nothing saved */ }
      for (const f of walk(hidden(n, 'sync.git', 'objects', 'pack')).filter((x) => x.endsWith('.pack'))) { fs.chmodSync(f, 0o600); const fd = fs.openSync(f, 'r+'); const size = fs.statSync(f).size; fs.writeSync(fd, crypto.randomBytes(Math.min(512, size >> 1)), 0, Math.min(512, size >> 1), size >> 2); fs.closeSync(fd); }
    } else if (how === 'older') {
      // the history silently slips back to an earlier version, and nothing about it is unreadable
      try { const older = w.git(n, ['rev-list', 'HEAD']).split('\n'); if (older.length < 2) return; w.git(n, ['update-ref', 'refs/heads/main', older[1 + r.int(older.length - 1)]]); } catch { return; /* benign: already damaged */ }
      await w.device(n, extra(n)).catch(() => undefined); return;
    } else if (how === 'objects') { fs.rmSync(hidden(n, 'sync.git', 'objects'), { recursive: true, force: true }); fs.mkdirSync(hidden(n, 'sync.git', 'objects'), { recursive: true }); }
    else if (how === 'index') { if (fs.existsSync(hidden(n, 'sync.git'))) fs.writeFileSync(hidden(n, 'sync.git', 'index'), r.chance(0.5) ? 'garbage' : ''); }
    else {
      // the list goes, and the history with it (a lost list alone changes nothing)
      for (const f of walk(hidden(n, 'mesh-files', 'agreed'))) { if (how === 'list-gone') fs.rmSync(f); else fs.truncateSync(f, fs.statSync(f).size >> 1); }
      listDamaged = true;
      fs.rmSync(hidden(n, 'sync.git', 'objects'), { recursive: true, force: true }); fs.mkdirSync(hidden(n, 'sync.git', 'objects'), { recursive: true });
    }
    // noticed by the next round, by a restart, or by "Try again"
    const next = r.pick(['round', 'restart', 'again']);
    if (next === 'restart') await w.device(n, extra(n)).catch(() => undefined);
    else if (next === 'again') await w.devs.get(n)!.project.tryAgain().catch(() => undefined);
  };

  // one history to start from (folders filled apart are a question for the person, not damage); keep.txt stays, so no folder is ever empty
  w.write('A', 'keep.txt', 'keep\n'); had.set('keep.txt', new Set(['A']));
  for (let i = 0; i < 3 + r.int(4); i++) make('A');
  if (!(await settle())) return ['never settled at the start'];
  for (let i = 0, len = 8 + r.int(14); i < len; i++) {
    const n = r.pick(NAMES);
    const k = r.pick(['make', 'make', 'edit', 'delete', 'delete', 'damage', 'damage', 'settle', 'settle', 'step', 'step', 'offline', 'online', 'restart']);
    if (k === 'make') make(n);
    else if (k === 'edit') { const f = r.pick([...had.keys()].filter((x) => !deleted.has(x) && !large(x) && has(n, x))); if (f) { fs.appendFileSync(path.join(w.devs.get(n)!.root, f), `more from ${n} ${++id}\n`); settled.delete(f); trace(`  ${n} edits ${f}`); } }
    // only a file every computer has in its newest state: a change still on its way rightly beats a deletion
    else if (k === 'delete') { const f = r.pick([...settled].filter((x) => x !== 'keep.txt' && has(n, x))); if (f) { w.rm(n, f); deleted.add(f); settled.delete(f); trace(`  ${n} deletes ${f}`); } }
    else if (k === 'damage') { trace(`[${i}]`); await damage(n); }
    else if (k === 'settle') { trace('  settle'); if (!(await settle())) return ['never settled']; }
    else if (k === 'step') { await w.step().catch(() => undefined); notes(); }
    else if (k === 'offline') { w.offline.add(n); trace(`  ${n} off`); }
    else if (k === 'online') w.offline.delete(n);
    else { await w.device(n, extra(n)); trace(`  ${n} restarts`); }
  }
  if (!(await settle())) return ['never settled at the end'];
  const broken: string[] = [];
  for (const [f, holders] of had) {
    if (deleted.has(f)) { if (!listDamaged && !together) for (const n of NAMES) if (has(n, f)) broken.push(`came back: ${f} on ${n}`); continue; }
    for (const n of holders) if (!has(n, f) && !(n === 'B' && f.includes(BAD))) broken.push(`removed and nobody deleted it: ${f} on ${n}`);
  }
  return broken;
}

const shard = process.env.DAMAGE_SHARD;
const from = shard ? Number(shard) * 50 : Number(process.env.DAMAGE_FROM ?? 0);
const count = shard ? 50 : Number(process.env.DAMAGE_COUNT ?? 2);
describe('random damage to the hidden history', () => {
  it(`seeds ${from} to ${from + count - 1}`, async () => {
    const failures: string[] = [];
    for (let seed = from; seed < from + count; seed++) {
      if (process.env.DAMAGE_SEED && seed !== Number(process.env.DAMAGE_SEED)) continue;
      const out = await run(seed, process.env.TRACE ? (l) => console.log(l) : undefined).catch((e: unknown) => { if (process.env.TRACE) console.log((e as Error).stack); return [`crashed: ${String(e).split("\n")[0].slice(0, 200)}`]; });
      if (out.length) { failures.push(`${seed}: ${out.slice(0, 3).join('; ')}`); console.log(`FAIL seed ${failures.at(-1)}`); }
    }
    expect(failures).toEqual([]);
  }, 3_600_000);
});
