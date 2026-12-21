// Measurement, not a pass/fail test: how long the main process stands still while a burst of git calls runs through OUR real helpers
// (card #377: the installed app froze for 1.5 s per 30 s window in spawn calls from the sync folder helper).
//
// Run it with:  MEASURE_SPAWN_STALL=1 npx vitest run tests/spawn-stall-measure.test.ts   (add MEASURE_AFTER=1 to go through the helper process; MEASURE_OUT=file to choose where the line goes)
// It prints one table. Without the variable it is skipped, so the normal suite never pays for it.
//
// WHY a ballast: starting a program from a big process is slow because the system copies the process's memory tables first (fork). The app's main
// process is a few hundred MB, a bare test process is ~60 MB, so without a ballast the numbers would hide the very cost being measured.
// The ballast is touched so it counts as resident, as the real heap does.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { monitorEventLoopDelay } from 'perf_hooks';
import cp, { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import { CarrierGit } from '../src/main/mesh/files/git-run';
import type { SyncSpace } from '../src/main/sync-spaces/types';

const ON = !!process.env.MEASURE_SPAWN_STALL;
const BALLAST_MB = Number(process.env.MEASURE_BALLAST_MB ?? 400);

describe.skipIf(!ON)('main-process stall during a burst of git calls', () => {
  it('measures the longest stand-still and the total time lost', async () => {
    // A hook that lets the same file measure BEFORE (no runner: nothing to import) and AFTER (the runner, started from compiled output).
    // MEASURE_AFTER=1: the helper process is compiled and used, as in the app. Without it every call runs in this process, which is exactly how the app ran before the helper existed.
    let after = false; let helperDir = '';
    if (process.env.MEASURE_AFTER) {
      const { useHelperScriptForTests } = await import('../src/main/proc-runner/proc-runner');
      helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-stall-helper-'));
      const src = path.join(__dirname, '..', 'src', 'main', 'proc-runner');
      execFileSync(process.execPath, [path.join(__dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc'), path.join(src, 'helper-entry.ts'), path.join(src, 'exec-core.ts'), '--outDir', helperDir, '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--types', 'node', '--moduleResolution', 'bundler', '--ignoreConfig'], { cwd: path.join(__dirname, '..'), stdio: 'pipe' });
      useHelperScriptForTests(path.join(helperDir, 'helper-entry.js')); after = true;
    }

    // The exact cost this card is about: time spent INSIDE the call that starts a program (it runs on the main thread and blocks it). Every way of starting
    // one (spawn, execFile, fork) ends in ChildProcess.prototype.spawn, so one wrapper sees them all, in this process only.
    let spawns = 0; let spawnMs = 0; let spawnMax = 0;
    const protoSpawn = (cp.ChildProcess.prototype as unknown as { spawn: (...a: unknown[]) => unknown });
    const origSpawn = protoSpawn.spawn;
    protoSpawn.spawn = function (this: unknown, ...a: unknown[]) { const s0 = performance.now(); if (process.env.MEASURE_LIST) fs.appendFileSync(process.env.MEASURE_LIST, JSON.stringify((a[0] as { file?: string; args?: string[] }).args?.slice(0, 4) ?? a[0]) + '\n'); try { return origSpawn.apply(this, a); } finally { const d = performance.now() - s0; spawns++; spawnMs += d; if (d > spawnMax) spawnMax = d; } };

    const ballast: Buffer[] = [];
    for (let i = 0; i < BALLAST_MB; i++) { const b = Buffer.alloc(1024 * 1024); b.fill(i & 255); ballast.push(b); }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-stall-'));
    const root = path.join(tmp, 'space'); fs.mkdirSync(root, { recursive: true });
    const space: SyncSpace = { id: 'project:stall', kind: 'project', root };
    const t = new GitTransport({ deviceName: 'Stall' });
    await t.init(space);
    const bare = path.join(tmp, 'remote.git'); fs.mkdirSync(bare); execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
    await t.setRemote(space, bare);
    const carrier = new CarrierGit({ gitDir: path.join(root, '.youcoded', 'sync.git'), cwd: root });

    const h = monitorEventLoopDelay({ resolution: 1 }); h.enable();
    // A second, independent view: a 5 ms ticker records the longest gap between two ticks, which is what a person feels as a freeze.
    let last = performance.now(); let worst = 0; let lost = 0;
    const tick = setInterval(() => { const n = performance.now(); const gap = n - last - 5; if (gap > 0) { lost += gap; if (gap > worst) worst = gap; } last = n; }, 5);

    const t0 = performance.now(); let calls = 0;
    // A "tick" of sync: change a few files, then push / history / pull, which run many git calls each; plus the carrier's own bursts.
    for (let round = 0; round < 6; round++) {
      for (let f = 0; f < 4; f++) fs.writeFileSync(path.join(root, `note-${round}-${f}.md`), `round ${round} file ${f}\n`.repeat(20));
      await t.push(space, `round ${round}`); await t.history(space, 10); await t.pull(space);
      await Promise.all(Array.from({ length: 12 }, () => carrier.run(['rev-parse', 'HEAD'], { ok: true })));
      calls += 12;
    }
    const wall = performance.now() - t0;
    clearInterval(tick); h.disable();
    const row = { mode: after ? 'through the helper process' : 'in this process (no helper)', ballastMB: BALLAST_MB, wallMs: Math.round(wall), longestGapMs: Math.round(worst), totalLostMs: Math.round(lost), loopDelayP99Ms: +(h.percentile(99) / 1e6).toFixed(1), loopDelayMaxMs: +(h.max / 1e6).toFixed(1), carrierCalls: calls, programsStartedHere: spawns, msInsideStartCalls: Math.round(spawnMs), slowestStartMs: +spawnMax.toFixed(1) };
    protoSpawn.spawn = origSpawn;
    // WHY a file: the suite's console filter hides test output; the caller reads this file
    fs.appendFileSync(process.env.MEASURE_OUT ?? path.join(os.tmpdir(), 'spawn-stall.jsonl'), JSON.stringify(row) + '\n');
    expect(ballast.length).toBe(BALLAST_MB);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (helperDir) fs.rmSync(helperDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 600_000);
});
