// "Add vision" to a model that is already downloaded. Load-bearing: the shadowing pair. `<cacheDir>/X.gguf` and
// `<cacheDir>/X/` are ONE model id to llama-server, which silently serves only one. So the invariant is re-checked after
// EVERY filesystem mutation the move makes: on success, on a failure at every step, through the rollback and the healing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  addVisionToModel, moveIntoOwnFolder, healInterruptedMove, interruptedMoveIds,
  REAL_MOVE_OPS, STILL_BUSY_MESSAGE, routerSilentMessage,
  type AddVisionEngine, type AddVisionTiming, type MoveOps,
} from '../src/main/models/add-vision';
import { scanGgufCache } from '../src/main/engine/cache-scan';
import type { EngineModelState } from '../src/shared/engine-types';
import type { QuantOption } from '../src/shared/model-manager-types';

let cacheDir: string;
beforeEach(() => { cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'add-vision-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(cacheDir, { recursive: true, force: true }); });

const VISION = { path: 'mmproj-F16.gguf', size: 900, sha256: null };
const record = (over: object) => JSON.stringify({
  v: 1, repo: 'unsloth/M-GGUF', quant: 'Q4_K_M', totalSizeBytes: 100, sha256ByFile: {}, startedAt: 1, completedAt: 2, ...over,
});
const write = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(cacheDir, rel)), { recursive: true });
  fs.writeFileSync(path.join(cacheDir, rel), body);
};

/** Put a finished, flat download on disk. Returns its model id. */
function installFlat(opts: { parts?: number; vision?: boolean; partial?: boolean } = {}): string {
  const stem = 'M-Q4_K_M';
  const parts = opts.parts ?? 1;
  const names = parts === 1 ? [`${stem}.gguf`]
    : Array.from({ length: parts }, (_, i) => `${stem}-${String(i + 1).padStart(5, '0')}-of-${String(parts).padStart(5, '0')}.gguf`);
  names.forEach((n, i) => write(n, `weights-${i}`));
  if (opts.partial) write(`${names[0]}.partial`, 'leftover');
  write(`${names[0]}.download.json`, record({ files: names.map((n) => `sub/${n}`), ...(opts.vision === false ? {} : { visionFile: VISION }) }));
  return names[0].replace(/\.gguf$/, '');
}

/** Everything under the cache dir, path -> contents, for exact before/after. */
function snapshot(dir = cacheDir, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) Object.assign(out, snapshot(path.join(dir, ent.name), rel));
    else out[rel] = fs.readFileSync(path.join(dir, ent.name), 'utf8');
  }
  return out;
}

/** THE invariant: a loadable flat file and a loadable folder of the same name must never both exist. */
function assertNoShadowPair(modelId: string): void {
  const flat = fs.existsSync(path.join(cacheDir, `${modelId}.gguf`));
  let folderHasGguf = false;
  try { folderHasGguf = fs.readdirSync(path.join(cacheDir, modelId)).some((n) => /\.gguf$/i.test(n)); } catch { /* no folder yet */ }
  if (flat && folderHasGguf) throw new Error(`SHADOWING PAIR: ${modelId}.gguf and ${modelId}/ are both loadable`);
}

/** Wrap every mutation the move makes so the invariant is re-checked as each lands, and record the order. `failAt` makes
 *  the Nth forward rename throw; `undoAlsoFails` breaks the rollback too. WHY the MoveOps seam: `import * as fs` is an ESM
 *  namespace vi.spyOn cannot redefine. */
function watchMoves(modelId: string, order: string[], failAt?: number, undoAlsoFails = false): MoveOps {
  let forward = 0;
  let failed = false;
  const check = () => assertNoShadowPair(modelId);
  return {
    mkdir: (dir) => { REAL_MOVE_OPS.mkdir(dir); check(); },
    rename: (from, to) => {
      if (!failed && forward === failAt) { failed = true; throw new Error('EACCES: permission denied, rename'); }
      if (failed && undoAlsoFails) throw new Error('EPERM: operation not permitted, rename');
      if (!failed) { forward += 1; order.push(path.basename(from)); }
      REAL_MOVE_OPS.rename(from, to);
      check();
    },
    rmdir: (dir) => { REAL_MOVE_OPS.rmdir(dir); check(); },
  };
}
const moveError = (fn: () => void): string => { try { fn(); } catch (e: any) { return e.message as string; } return ''; };

describe('moving a model into its own folder — the shadowing pair never exists', () => {
  it('a single file moves by rename, manifest first, so the flat file stays the only loadable copy until one atomic handover', () => {
    const id = installFlat();
    const order: string[] = [];
    const inode = fs.statSync(path.join(cacheDir, `${id}.gguf`)).ino;
    moveIntoOwnFolder(cacheDir, id, `${id}.gguf`, 1, watchMoves(id, order));
    // Rename keeps the inode; copy-then-delete (briefly both layouts loadable inside one call) would not.
    expect(fs.statSync(path.join(cacheDir, id, `${id}.gguf`)).ino).toBe(inode);
    expect(order).toEqual([`${id}.gguf.download.json`, `${id}.gguf`]);
    expect(fs.existsSync(path.join(cacheDir, `${id}.gguf`))).toBe(false);
  });

  it('a split set moves manifest, partial, part 1 (the handover), then followers; every file is the SAME file, moved', () => {
    const id = installFlat({ parts: 3, partial: true });
    const order: string[] = [];
    const inodes = fs.readdirSync(cacheDir).map((n) => [n, fs.statSync(path.join(cacheDir, n)).ino] as const);
    moveIntoOwnFolder(cacheDir, id, `${id}.gguf`, 3, watchMoves(id, order));
    for (const [name, ino] of inodes) expect(fs.statSync(path.join(cacheDir, id, name)).ino).toBe(ino);
    expect(order).toEqual([
      `${id}.gguf.download.json`, `${id}.gguf.partial`,   // neither is a *.gguf: the folder is still not a model
      `${id}.gguf`,                                        // THE handover
      'M-Q4_K_M-00002-of-00003.gguf', 'M-Q4_K_M-00003-of-00003.gguf',
    ]);
    expect(Object.keys(snapshot()).sort()).toEqual([
      `${id}/${id}.gguf`, `${id}/${id}.gguf.download.json`, `${id}/${id}.gguf.partial`,
      `${id}/M-Q4_K_M-00002-of-00003.gguf`, `${id}/M-Q4_K_M-00003-of-00003.gguf`,
    ]);
  });

  it('a failure at EVERY step rolls back to exactly what was there, still flat and loadable', () => {
    let firstMessage = '';
    for (let failAt = 0; failAt < 5; failAt++) {   // 5 files move for a 3-part set
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const id = installFlat({ parts: 3, partial: true });
      const before = snapshot();
      const message = moveError(() => moveIntoOwnFolder(cacheDir, id, `${id}.gguf`, 3, watchMoves(id, [], failAt)));
      expect(message).toContain('EACCES');
      expect(message).toContain(id);
      firstMessage ||= message;
      expect(snapshot()).toEqual(before);                         // byte-for-byte, same paths
      expect(fs.existsSync(path.join(cacheDir, id))).toBe(false); // no empty folder left
    }
    expect(firstMessage).toBeTruthy();
  });

  it('a folder that cannot be created (a file OR a folder already in the way) is reported with the OS error and changes nothing', () => {
    for (const inTheWay of ['file', 'folder']) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const id = installFlat();
      // mkdir is deliberately NOT recursive: a directory in the way must error, not merge (and it is the mutex between concurrent calls).
      if (inTheWay === 'file') write(id, 'in the way'); else write(`${id}/someone-elses-notes.txt`, 'keep me');
      const before = snapshot();
      expect(moveError(() => moveIntoOwnFolder(cacheDir, id, `${id}.gguf`, 1))).toContain('EEXIST');
      expect(snapshot()).toEqual(before);
    }
  });

  it('the rollback removes the folder only if EMPTY, and a failed rollback says where the files are', () => {
    const id = installFlat();
    const ops = watchMoves(id, [], 1);   // fail the model file's move
    // Another instance (dev and built app share this cache) drops a file just before the undo finishes: rmdir refuses where a recursive force would delete it.
    const stray = path.join(cacheDir, id, 'another-instance-wrote-this.txt');
    const guarded: MoveOps = { ...ops, rmdir: (dir) => { fs.writeFileSync(stray, 'not mine'); ops.rmdir(dir); } };
    const strayMsg = moveError(() => moveIntoOwnFolder(cacheDir, id, `${id}.gguf`, 1, guarded));
    expect(fs.readFileSync(stray, 'utf8')).toBe('not mine');
    expect(strayMsg).toContain('ENOTEMPTY');

    // Every undo fails: the message must point at the folder the files are stranded in, unlike a clean rollback.
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const id2 = installFlat({ parts: 2 });
    const stranded = moveError(() => moveIntoOwnFolder(cacheDir, id2, `${id2}.gguf`, 2, watchMoves(id2, [], 2, true)));
    expect(stranded).toContain('EACCES');
    expect(stranded).toContain('EPERM');
    expect(stranded).toContain(path.join(cacheDir, id2));
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    installFlat({ parts: 2 });
    const clean = moveError(() => moveIntoOwnFolder(cacheDir, id2, `${id2}.gguf`, 2, watchMoves(id2, [], 0)));
    expect(clean).not.toContain(path.join(cacheDir, id2));
  });
});

// ------------------------------------------------------------- the sequence

interface Recorder { log: string[]; engine: AddVisionEngine; downloads: Array<{ repo: string; quant: QuantOption }>; timing: AddVisionTiming }

/** A fake engine plus a fake clock. `inFlight` and `states` are read one entry per call, the LAST repeating forever. */
function recorder(opts: { running?: boolean; inFlight?: number[]; states?: Array<EngineModelState | null> } = {}): Recorder {
  const log: string[] = [];
  const inFlight = opts.inFlight ?? [0];
  const states = opts.states ?? ['unloaded' as EngineModelState];
  let idleCalls = 0, stateCalls = 0, clock = 1_000;
  return {
    log, downloads: [],
    engine: {
      running: () => opts.running ?? true,
      inFlightFor: () => inFlight[Math.min(idleCalls++, inFlight.length - 1)],
      unload: async () => { log.push('unload'); },
      modelState: async () => { log.push('poll'); return states[Math.min(stateCalls++, states.length - 1)]; },
      refreshModels: async () => { log.push('reload'); },
    },
    timing: {
      idlePollMs: 1_000, idleMaxWaitMs: 10_000, unloadPollMs: 250, unloadTimeoutMs: 1_000,
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; log.push(`sleep:${ms}`); },
    },
  };
}
const start = (r: Recorder) => (repo: string, quant: QuantOption) => {
  r.log.push('download');
  r.downloads.push({ repo, quant });
  return Promise.resolve({ downloadId: 'dl-1' });
};
const run = (id: string, r: Recorder) => addVisionToModel(cacheDir, id, r.engine, start(r), r.timing);

describe('adding vision — order of operations', () => {
  it('waits for the model to go idle, unloads it, waits for it to REALLY unload, moves, tells the router, then downloads', async () => {
    const id = installFlat();
    const r = recorder({ inFlight: [2, 1, 0], states: ['loaded', 'sleeping', 'unloaded'] });
    expect(await run(id, r)).toEqual({ downloadId: 'dl-1' });
    expect(r.log).toEqual([
      'sleep:1000', 'sleep:1000', 'unload',
      'poll', 'sleep:250', 'poll', 'sleep:250', 'poll',   // loaded -> sleeping -> unloaded
      'reload', 'download',
    ]);
    expect(fs.existsSync(path.join(cacheDir, id, `${id}.gguf`))).toBe(true);
    // The downloader gets the manifest's repo, file set and vision file: the folder is where it lands.
    expect(r.downloads[0].repo).toBe('unsloth/M-GGUF');
    expect(r.downloads[0].quant).toMatchObject({ quant: 'Q4_K_M', files: [`sub/${id}.gguf`], visionFile: VISION, visionBytes: 900 });
  });

  it('a model that never unloads aborts and moves NOTHING; a silent router says THAT, not "busy"', async () => {
    const id = installFlat();
    const before = snapshot();
    const busy = recorder({ states: ['sleeping'] });   // frees memory, the child still holds the file
    await expect(run(id, busy)).rejects.toThrow(STILL_BUSY_MESSAGE);
    expect(snapshot()).toEqual(before);
    expect(busy.log).not.toContain('download');
    // "Do not know" and "still busy" are different facts; reporting busy would state a cause nobody established.
    const silent = recorder({ states: [null] });
    await expect(run(id, silent)).rejects.toThrow(routerSilentMessage(id));
    expect(routerSilentMessage(id)).not.toBe(STILL_BUSY_MESSAGE);
    expect(snapshot()).toEqual(before);
    expect(silent.log).not.toContain('download');
  });

  it('the idle wait is BOUNDED, and with no engine running there is no unload, no poll', async () => {
    const id = installFlat();
    const busy = recorder({ inFlight: [1] });   // never drops to zero
    await run(id, busy);
    expect(busy.log.filter((l) => l === 'sleep:1000')).toHaveLength(10);   // 10 s bound at a 1 s poll, then it goes ahead
    expect(busy.log).toContain('download');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const idle = installFlat();
    const off = recorder({ running: false, states: [null] });   // polling null would refuse a safe move
    await run(idle, off);
    expect(off.log).toEqual(['reload', 'download']);
  });

  it('a model already in its folder (crash-recovery state) only downloads: no move, no reload', async () => {
    const id = 'M-Q4_K_M';
    write(`${id}/${id}.gguf`, 'weights-0');
    write(`${id}/${id}.gguf.download.json`, record({ files: [`sub/${id}.gguf`], visionFile: VISION }));
    const r = recorder();
    const before = snapshot();
    await run(id, r);
    expect(r.log).toEqual(['unload', 'poll', 'download']);
    expect(snapshot()).toEqual(before);
  });
});

describe('adding vision — what it refuses, and why', () => {
  const cases: Array<[string, () => string]> = [
    ['not installed', () => 'Ghost-Q4_K_M'],
    ['download never finished', () => {
      write('H-00001-of-00002.gguf', 'half');
      write('H-00001-of-00002.gguf.download.json', record({ repo: 'unsloth/H-GGUF', startedAt: 1, completedAt: undefined, files: ['sub/H-00001-of-00002.gguf', 'sub/H-00002-of-00002.gguf'], visionFile: VISION }));
      return 'H-00001-of-00002';
    }],
    ['no manifest at all', () => { write('Bare-Q4_K_M.gguf', 'weights'); return 'Bare-Q4_K_M'; }],
    ['manifest whose repo was never found', () => {
      write('Un-Q4_K_M.gguf', 'weights');
      write('Un-Q4_K_M.gguf.download.json', record({ repo: null, files: ['Un-Q4_K_M.gguf'] }));
      return 'Un-Q4_K_M';
    }],
    ['repo publishes no vision file', () => installFlat({ vision: false })],
    ['already has its vision file', () => {
      write('M-Q4_K_M/M-Q4_K_M.gguf', 'weights');
      write('M-Q4_K_M/mmproj-F16.gguf', 'eye');
      return 'M-Q4_K_M';
    }],
    // Unchecked, the projector would land in `Other-Q4_K_M/`, which the engine never reads this model from.
    ['record names a different file than the one on disk', () => {
      write('Odd-Q4_K_M.gguf', 'weights');
      write('Odd-Q4_K_M.gguf.download.json', record({ repo: 'unsloth/Odd-GGUF', files: ['sub/Other-Q4_K_M.gguf'], visionFile: VISION }));
      return 'Odd-Q4_K_M';
    }],
  ];
  it('the "different file" refusal names the file the record really describes, or says none, never "undefined"', async () => {
    const refuse = async (files: string[]) => {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      write('Odd-Q4_K_M.gguf', 'weights');
      write('Odd-Q4_K_M.gguf.download.json', record({ repo: 'unsloth/Odd-GGUF', files, visionFile: VISION }));
      return run('Odd-Q4_K_M', recorder()).then(() => '', (e) => String(e.message));
    };
    expect(await refuse(['sub/Other-Q4_K_M.gguf'])).toContain('Other-Q4_K_M');
    const none = await refuse([]);
    expect(none).not.toMatch(/undefined|\(\)/);
    expect(none).toContain('Odd-Q4_K_M');
    expect(none).not.toContain('Other-Q4_K_M');
  });

  it('each refusal touches nothing, never reaches the engine, names the model, and reads differently from every other', async () => {
    const messages: string[] = [];
    for (const [what, setUp] of cases) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const id = setUp();
      const before = snapshot();
      const r = recorder();
      const err = await run(id, r).then(() => null, (e) => e as Error);
      expect(err, what).not.toBeNull();
      expect(err!.message, what).toContain(id);
      expect(snapshot(), what).toEqual(before);
      expect(r.log, what).toEqual([]);   // refused before the engine was touched at all
      messages.push(err!.message.split(id).join('<id>'));   // compare the reasons, not the model names
    }
    // "No record" appears for two causes on purpose (same advice); every other refusal is its own message.
    expect(new Set(messages).size).toBe(cases.length - 1);
    expect(messages[2]).toBe(messages[3]);
  });
});

// A crash between the move's syscalls is harmless to what the engine serves but leaves untidy states that were dead ends.
describe('healing a move that crashed halfway', () => {
  /** Move the named files of a freshly installed flat model into its folder, simulating a crash after them. */
  function crashedAfter(parts: number, moved: string[]): string {
    const id = installFlat({ parts });
    fs.mkdirSync(path.join(cacheDir, id));
    for (const name of moved) fs.renameSync(path.join(cacheDir, name), path.join(cacheDir, id, name));
    return id;
  }
  const id1 = 'M-Q4_K_M';
  const id3 = 'M-Q4_K_M-00001-of-00003';
  const crashes: Array<[string, () => string]> = [
    ['after the record only', () => crashedAfter(1, [`${id1}.gguf.download.json`])],
    ['after part 1, followers not moved', () => crashedAfter(3, [`${id3}.gguf.download.json`, `${id3}.gguf`])],
    ['after part 2 of 3', () => crashedAfter(3, [`${id3}.gguf.download.json`, `${id3}.gguf`, 'M-Q4_K_M-00002-of-00003.gguf'])],
  ];

  it.each(crashes)('puts everything back beside the weights, never loadable on both sides, so the model is pickable again (%s)', (_n, crash) => {
    const id = crash();
    expect(interruptedMoveIds(cacheDir)).toEqual([id]);
    // Split across two directories scanGgufCache (which needs a COMPLETE set in one place) hides the model from the picker.
    if (_n !== crashes[0][0]) expect(scanGgufCache(cacheDir)).toEqual([]);
    expect(healInterruptedMove(cacheDir, id, watchMoves(id, []))).toBe(true);   // throws if the pair ever exists
    expect(fs.existsSync(path.join(cacheDir, `${id}.gguf`))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, id))).toBe(false);
    expect(scanGgufCache(cacheDir).map((m) => m.id)).toEqual([id]);
  });

  it('adding vision heals before reading anything, so a retry after a crash just works', async () => {
    const id = crashes[0][1]();
    const r = recorder();
    expect(await run(id, r)).toEqual({ downloadId: 'dl-1' });
    expect(fs.existsSync(path.join(cacheDir, id, `${id}.gguf`))).toBe(true);
    expect(r.log).toContain('download');
  });

  it.each<[string, () => string]>([
    ['a real vision model with a flat namesake beside it', () => {
      const id = installFlat();
      write(`${id}/${id}.gguf`, 'other build'); write(`${id}/mmproj-F16.gguf`, 'eye');
      return id;
    }],
    ['a leftover projector folder beside a complete flat model', () => {
      const id = installFlat();
      write(`${id}/mmproj-F16.gguf`, 'eye');
      return id;
    }],
    ['two unrelated part-sets of the same name that do not add up', () => {
      const id = 'M-Q4_K_M-00001-of-00003';
      write(`${id}.gguf`, 'build A part 1'); write(`${id}/M-Q4_K_M-00002-of-00003.gguf`, 'build B part 2');
      return id;
    }],
    ['two complete copies of the same id', () => {
      const id = installFlat();
      write(`${id}/${id}.gguf`, 'other build');
      return id;
    }],
    ['a folder holding a whole model and a stray flat .partial', () => {
      write('P-Q4_K_M.gguf.partial', 'stray'); write('P-Q4_K_M/P-Q4_K_M.gguf', 'whole');
      return 'P-Q4_K_M';
    }],
  ])('leaves %s exactly alone', (_n, setUp) => {
    const id = setUp();
    const before = snapshot();
    expect(healInterruptedMove(cacheDir, id)).toBe(false);
    expect(snapshot()).toEqual(before);
  });
});
