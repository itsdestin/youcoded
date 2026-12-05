// THE REHEARSAL HARNESS: the dry run of the owner's Phase 7 acceptance ("rehearsed on copies of the owner's four devices, updated one at a time: the inventory tool shows every chat once on
// every device; rollback rehearsed"). Everything lives in temp folders and the in-memory relay; no real data, no network, nothing outside the test's own folders.
//
// WHAT IT BUILDS: N synthetic "devices". Each has a data folder shaped like today's app data (original chat files under `.claude/projects`, today's sync copy under
// `YouCoded/Personal/Conversations`) and, once switched, a REAL MeshService (service-world.ts) joined to the others over the in-memory relay. "Today's GitHub sync" is a small stand-in
// (`FakeGithub`) that behaves like the real one where it matters for the switch: a pass mirrors originals in, pushes longer copies (a copy that is not an extension of GitHub's is a conflict,
// kept apart), and, while the device still runs old sync, pulls longer copies down and writes them back as chat files. After a switch the device only pushes its own branch.
//
// WHAT IT DRIVES: the real state machine and driver (machine.ts, driver.ts), the real import (import.ts) and the real write-back (rollback.ts), with effects wired to the harness's devices.
// `world.running(name)` tells which sync is ACTUALLY running on a device right now; the harness asserts after every step that it is never both.
import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { MeshService } from '../../src/main/mesh/service';
import { serviceWorld } from './service-world';
import { FileSwitchStorage, SwitchDriver, type Outcome } from '../../src/main/mesh/switchover/driver';
import { importOutcome, type ImportSink } from '../../src/main/mesh/switchover/import';
import { exportOutcome, type RollbackSource } from '../../src/main/mesh/switchover/rollback';
import { compareInventories, deviceFolders, meshViewFromService, takeInventory, type Comparison, type Inventory, type Lens } from '../../src/main/mesh/switchover/inventory';
import { seedHash } from '../../src/main/mesh/switchover/chainscan';
import { backupBranch, newBackupId } from '../../src/main/mesh/switchover/lane';
import { hex } from '../../src/main/mesh/store/chain';
import { createHash } from 'node:crypto';
import { ccChat } from './switchover-kit';

type Lines = Buffer[];
const readLines = (f: string): Lines => { const b = fs.readFileSync(f); const out: Lines = []; let s = 0; for (let i = 0; i < b.length; i++) if (b[i] === 0x0a) { out.push(b.subarray(s, i + 1)); s = i + 1; } return out; };
const writeLines = (f: string, l: Lines): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.concat(l)); };
const isPrefix = (a: Lines, b: Lines): boolean => a.length <= b.length && a.every((x, i) => x.equals(b[i]));

/** Today's GitHub, as far as the switch cares. */
export class FakeGithub {
  main = new Map<string, { proj: string; lines: Lines }>();
  backups = new Map<string, Map<string, Lines>>();
  conflicts: string[] = [];
  /** Test knob: make the next N pushes fail (a refused push; the last sync must then not count as done). */
  failPushes = 0;
  /** Chats today's sync neither uploads nor writes back (their project does not resolve on the devices): they live only in the copy today's sync keeps on the device that has them. */
  neverShared = new Set<string>();
}

export interface Device {
  name: string; home: string; dir: string;
  driver: SwitchDriver; backupId: string;
  /** What is really running now. */
  oldPull: boolean; meshRunning: boolean; lane: boolean;
  svc: MeshService | null;
}

export function rehearsal(names: string[]) {
  const W = serviceWorld(names);
  const gh = new FakeGithub();
  const devs: Record<string, Device> = {};
  let first: string | null = null;
  const chatPath = (d: Device, proj: string, id: string): string => path.join(d.home, '.claude', 'projects', proj, `${id}.jsonl`);
  // WHY one fixed key: today's sync names the mirror folder after the BASENAME OF THE CHAT'S PROJECT PATH (conversations/service.ts mirrorIn), not after Claude Code's folder; the synthetic chats all say `/synthetic/project`
  const MIRROR_KEY = 'project';
  const mirrorPath = (d: Device, _proj: string, id: string): string => path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', 'transcripts', MIRROR_KEY, `${id}.jsonl`);
  const walk = (root: string): Array<{ proj: string; id: string }> => {
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((p) => fs.readdirSync(path.join(root, p.name)).filter((n) => n.endsWith('.jsonl') && !n.includes(' (from ')).map((n) => ({ proj: p.name, id: n.slice(0, -6) })));
  };

  /** One pass of today's sync on a device. `pull` = two-way (not yet switched); otherwise only its own backup branch is pushed. */
  function oldSyncPass(d: Device, mode: 'two-way' | 'push-only'): Outcome {
    if (gh.failPushes > 0) { gh.failPushes--; return { ok: false, reason: 'the push was refused' }; }
    // mirror-in: a longer original replaces a shorter mirror (grow only)
    for (const { proj, id } of walk(path.join(d.home, '.claude', 'projects'))) {
      const o = readLines(chatPath(d, proj, id)); const mp = mirrorPath(d, proj, id);
      const m = fs.existsSync(mp) ? readLines(mp) : null;
      if (!m || (o.length > m.length && isPrefix(m, o))) writeLines(mp, o);
    }
    const mirrors = walk(path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', 'transcripts')).filter((x) => !gh.neverShared.has(x.id)).map((x) => ({ proj: 'proj', id: x.id }));
    if (mode === 'push-only') {
      const b = gh.backups.get(backupBranch(d.backupId)) ?? new Map<string, Lines>(); gh.backups.set(backupBranch(d.backupId), b);
      for (const { proj, id } of mirrors) b.set(`${proj}/${id}`, readLines(mirrorPath(d, proj, id)));
      return { ok: true };
    }
    for (const { proj, id } of mirrors) {
      const m = readLines(mirrorPath(d, proj, id)); const g = gh.main.get(id);
      if (!g) gh.main.set(id, { proj, lines: m });
      else if (m.length > g.lines.length && isPrefix(g.lines, m)) gh.main.set(id, { proj: g.proj, lines: m });
      else if (!isPrefix(m, g.lines)) gh.conflicts.push(`${d.name}:${id}`);        // diverged: today's sync keeps both as conflict copies; not combined
    }
    // pull + materialize: a longer GitHub copy becomes the mirror and the chat file (never over a diverged one)
    for (const [id, g] of gh.main) {
      const mp = mirrorPath(d, g.proj, id); const m = fs.existsSync(mp) ? readLines(mp) : null;
      if (!m || (g.lines.length > m.length && isPrefix(m, g.lines))) writeLines(mp, g.lines);
      // WHY only into a project folder the device has: today's sync writes a chat file back only where the chat's project resolves on this device (resolve-local-project.ts); a chat whose
      // project is not here stays in today's sync copy only. That is exactly the "only today's sync still holds it" case the import must not lose.
      const cp = chatPath(d, g.proj, id); const c = fs.existsSync(cp) ? readLines(cp) : null;
      if (fs.existsSync(path.dirname(cp)) && (!c || (g.lines.length > c.length && isPrefix(c, g.lines)))) writeLines(cp, g.lines);
    }
    for (const { id } of walk(path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', 'transcripts'))) {
      const proj = MIRROR_KEY;
      const rf = path.join(d.home, 'YouCoded', 'Personal', 'Conversations', 'claude', `${id}.json`);
      if (!fs.existsSync(rf)) { fs.mkdirSync(path.dirname(rf), { recursive: true }); fs.writeFileSync(rf, JSON.stringify({ schema: 1, id, provider: 'claude', projectName: proj, originalPath: `/synthetic/${proj}`, title: 'Synthetic', lastActive: '2026-01-01T00:00:00.000Z', device: d.name, flags: {}, transcriptRef: `claude/transcripts/${proj}/${id}.jsonl`, createdAt: '2026-01-01T00:00:00.000Z', note: '', noteUpdatedAt: '2026-01-01T00:00:00.000Z' })); }
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------------------------------------------------------------------ the Mesh side of a device
  function testControlSink(svc: MeshService): ImportSink {
    const chatOf = new Map<string, string>();
    const headOf = async (v: Buffer): Promise<{ lines: number; hash: string }> => { const h = (await svc.repHeads()).find((x) => x.version === v.toString('hex')); if (!h) throw new Error('unknown version'); return { lines: h.lines, hash: h.hash }; };
    return {
      // WHY the test control: the service keeps its replicator private; `repCreate` derives the same root id as the real adapter does (deriveRootId over set, chat, device, nonce) and is idempotent
      ensure: async (chatId, _runtime, nonce) => { const v = await svc.repCreate(nonce, chatId); chatOf.set(v.toString('hex'), chatId); return v; },
      head: headOf,
      async hashAt(v, n) {
        const h = await headOf(v); if (n > h.lines) return null;
        let prev = seedHash(chatOf.get(v.toString('hex')) as string);
        if (n > 0) for (const l of await svc.repRead(v, 0, n)) prev = createHash('sha256').update(prev).update(l).digest();
        return hex(prev);
      },
      async append(v, lines) { const r = await svc.repAppend(v, lines); if (r.result !== 'saved' && r.result !== 'already-saved') throw new Error(`waiting: ${r.result}`); return { lines: r.lines, hash: r.hash }; },
    };
  }
  const mineByChat = (svc: MeshService) => async (): Promise<Map<string, Array<{ lines: number; hash: string }>>> => {
    const heads = new Map((await svc.repHeads()).map((h) => [h.version, h]));
    const out = new Map<string, Array<{ lines: number; hash: string }>>();
    for (const c of await svc.chats()) for (const v of c.versions) if (v.mine) { const h = heads.get(v.version); if (h) out.set(c.chatId, [...(out.get(c.chatId) ?? []), { lines: h.lines, hash: h.hash }]); }
    return out;
  };
  const rollbackSource = (svc: MeshService): RollbackSource => ({
    chats: async () => (await svc.chats()).map((r) => ({ chatId: r.chatId, runtime: r.runtime, title: r.title, project: r.project, lastUsedMs: r.lastUsedMs, deleted: r.deleted, versions: r.versions.map((v) => ({ version: v.version, lines: v.lines, stored: v.stored })) })),
    lines: (v, a, b) => svc.chatLines(v, a, b),
  });

  /** What each device's effects do. `pairOnSwitch`: the user pairs the device the moment its Mesh is on (otherwise the import waits, named, until `pair` is called). */
  const knobs = { pairOnSwitch: true };

  function effectsFor(d: Device) {
    return {
      async run(action: string): Promise<Outcome | void> {
        switch (action) {
          case 'run-last-sync': { const o = oldSyncPass(d, 'two-way'); return o; }
          case 'disable-old-pull': d.oldPull = false; break;
          case 'enable-old-pull': d.oldPull = true; break;
          case 'start-backup-lane': d.lane = true; break;
          case 'stop-backup-lane': d.lane = false; break;
          case 'start-mesh': {
            if (!d.svc) {
              d.svc = (await W.boot(d.name)).svc;
              if (first === null) { first = d.name; await d.svc.createSet(); }
              else if (knobs.pairOnSwitch) await W.pair(first, d.name);
            } else d.svc.setOffline(false);
            d.meshRunning = true; break;
          }
          case 'stop-mesh': {
            // WHY not stopped outright during a rollback: the write-back reads the store through the running service (the real code needs a read path for a stopped store: see the report);
            // the Mesh is cut off from the network and the chat feed no longer matters (nothing new is copied) the moment this flag drops
            if (d.svc) d.svc.setOffline(true);
            d.meshRunning = false; break;
          }
          case 'run-import': {
            const svc = d.svc as MeshService;
            if (!svc.inSet()) return { ok: false, reason: 'this device is not paired yet, so it has no set to import into' };
            return importOutcome({ sink: testControlSink(svc), roots: { chatRoots: [{ runtime: 'claude-code', dir: path.join(d.home, '.claude', 'projects') }], oldSyncConversationsDir: deviceFolders(d.home).oldSyncConversationsDir }, markerDir: path.join(d.dir, 'switchover'), drainFeed: () => svc.chatFeedPoke(), mineByChat: mineByChat(svc) });
          }
          case 'export-store-to-old': {
            const svc = d.svc as MeshService;
            return exportOutcome({ source: rollbackSource(svc), conversationsDir: deviceFolders(d.home).oldSyncConversationsDir as string, deviceName: d.name, now: () => Date.UTC(2026, 11, 20), reportDir: path.join(d.dir, 'switchover') });
          }
        }
        expect(d.oldPull && d.meshRunning, `${d.name} after ${action}`).toBe(false);   // THE RULE, after every single action
      },
    };
  }

  function device(name: string): Device {
    if (devs[name]) return devs[name];
    const dir = W.dirs[name]; const home = path.join(dir, 'home');
    const d = { name, home, dir, oldPull: true, meshRunning: false, lane: false, svc: null, backupId: newBackupId() } as unknown as Device;
    d.driver = new SwitchDriver(new FileSwitchStorage(path.join(dir, 'switchover')), effectsFor(d) as never);
    devs[name] = d;
    return d;
  }
  for (const n of names) { device(n); fs.mkdirSync(path.join(devs[n].home, '.claude', 'projects', 'proj'), { recursive: true }); }   // every device has the project

  const world = {
    W, gh, devs, knobs,
    running: (n: string): { oldPull: boolean; mesh: boolean } => ({ oldPull: devs[n].oldPull, mesh: devs[n].meshRunning }),
    oldSyncPass: (n: string): Outcome => oldSyncPass(devs[n], 'two-way'),
    laneBranchPush: (n: string): Outcome => oldSyncPass(devs[n], 'push-only'),
    /** A chat file as the old system would have it on a device (original and mirror both written, as one old sync pass leaves them). */
    putChat(n: string, id: string, lines: Lines, proj = 'proj'): void { writeLines(chatPath(devs[n], proj, id), lines); },
    /** A chat only today's sync copy still holds on this device (Claude Code cleaned the original up; GitHub never had it from here). */
    putMirrorOnly(n: string, id: string, lines: Lines): void { writeLines(mirrorPath(devs[n], 'proj', id), lines); },
    putNativeChat(n: string, id: string, lines: Lines): void { writeLines(path.join(devs[n].home, '.youcoded', 'sessions', 'proj', `${id}.jsonl`), lines); },
    async switchDevice(n: string): Promise<void> { await devs[n].driver.dispatch({ type: 'update-arrived' }); assertNeverBoth(); },
    async pair(n: string): Promise<void> { if (first === null || first === n) throw new Error('nothing to pair with'); await W.pair(first, n); },
    async rollbackDevice(n: string): Promise<void> { await devs[n].driver.dispatch({ type: 'rollback' }); assertNeverBoth(); },
    async inventories(ns: string[] = names): Promise<Inventory[]> {
      const out: Inventory[] = [];
      for (const n of ns) {
        const d = devs[n];
        const mesh = d.svc && d.svc.inSet() ? meshViewFromService(d.svc as never) : undefined;
        out.push(await takeInventory({ device: n, ...deviceFolders(d.home), nativeSessionsDir: path.join(d.home, '.youcoded', 'sessions'), mesh }));
      }
      return out;
    },
    async compare(lens: Lens, ns: string[] = names): Promise<Comparison> { return compareInventories(await world.inventories(ns), { lens }); },
    /** The Mesh has stopped moving: every device lists the same versions of every chat, each fully copied. (Compare only after this, or a verdict is about a half-copied world.) */
    async meshSettled(ns: string[] = names): Promise<boolean> {
      const shapes: string[] = [];
      for (const i of await world.inventories(ns)) shapes.push(JSON.stringify(i.chats.filter((c) => c.mesh).map((c) => [c.chatId, c.mesh!.versions.map((v) => [v.version, v.lines, v.hash, v.damaged ?? '']).sort()])));
      return shapes.every((x) => x === shapes[0]) && !shapes[0].includes('not copied');
    },
    async stopAll(): Promise<void> { await W.stopAll(); },
  };
  function assertNeverBoth(): void { for (const n of names) expect(devs[n].oldPull && devs[n].meshRunning, `${n}: both syncs running`).toBe(false); }
  return world;
}

/** The standard scenario: shared chats at different lengths, chats on one device only, a chat whose original is gone, a pair of chats that both devices continued (diverged), a native chat. */
export function seedScenario(r: ReturnType<typeof rehearsal>, names: string[]): { shared: string; diverged: string; gone: string } {
  const [d1, d2, d3] = names;
  const sh = ccChat('shared', 3);
  r.putChat(d1, 'shared', sh); r.putChat(d2, 'shared', sh.slice(0, 10)); if (d3) r.putChat(d3, 'shared', sh.slice(0, 5));
  const base = ccChat('base', 2);
  r.putChat(d1, 'diverged', [...base, ...ccChat('on-d1', 1)]); r.putChat(d2, 'diverged', [...base, ...ccChat('on-d2', 1)]);
  r.putChat(d1, 'only-d1', ccChat('only-d1', 2)); r.putChat(d2, 'only-d2', ccChat('only-d2', 1));
  r.gh.neverShared.add('gone'); r.putMirrorOnly(d1, 'gone', ccChat('gone', 2));
  if (d3) r.putNativeChat(d3, 'native-1', [Buffer.from('{"v":1}\n')]);
  return { shared: 'claude-code:shared', diverged: 'claude-code:diverged', gone: 'claude-code:gone' };
}
