// llama-server lifecycle in router mode: no -m; it discovers GGUFs in --models-dir at BOOT ONLY (rescan: "router rescan"
// below), hot-loads, LRU-evicts and isolates each model in a child. Settings are read fresh every spawn; per-model ones go
// in the preset file, because the router's own command line overrides every preset (a `-c` there defeats them).
import { engineStartupMessage } from '../../shared/engine-output';
import { spawn, ChildProcess, execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import type { EngineModel, EngineModelState, EngineRunState, EngineSpeedSettings } from '../../shared/engine-types';
import type { ModelSettings, ReplySettings } from '../../shared/model-manager-types';
import { scanGgufCache, scanGgufCacheAsync } from './cache-scan';
import { isFollowerPart } from '../../shared/gguf-split';
import { renderPresetFile, writePresetFile, type ExternalPresetModel } from './model-presets';
import { openEngineLog, type EngineLog } from './engine-log';
import { slotField } from './slot-pins';
import { scrubAppOnlyEnv } from '../child-env';

/** Spawn settings from `~/.youcoded/config.json`, re-read at every spawn and idle check. */
export interface EngineSpawnConfig {
  cacheDir: string;  // --models-dir, also exported as LLAMA_CACHE
  contextSize: number;  // preset `[*] ctx-size` (a model may override)
  sleepIdleSeconds?: number;  // preset `[*] sleep-idle-seconds`; default 900
  /** Every-model settings; an absent one is the engine's own (speculative is on unless false). */
  speed?: Partial<EngineSpeedSettings>;
  /** Maker reply values per model id, written where the user has set nothing. */
  makerSampling?: ReadonlyMap<string, Partial<ReplySettings>>;
  /** Models whose file carries MTP heads (their preset section turns MTP on). Absent = none known. */
  mtpModelIds?: readonly string[];
  /** Per-model preset sections. The key is a FILENAME, so read it only with an own-property check. */
  models?: Readonly<Record<string, Partial<ModelSettings>>> | null;
  /** Models in user-added folders (connected, deduped), from an in-memory index so no drive is read.
   *  Each becomes a preset section with its absolute path. */
  externalModels?: readonly ExternalPresetModel[];
}

export interface EngineSupervisorOpts {
  binaryPath: string;
  port: number;
  /** Records this copy's engine pid (per profile): the only process a later run may stop. */
  pidFilePath?: string;
  /** This copy's engine folder, for recognising a leftover that has no pid record. */
  engineRoot?: string;
  /** Test seam. */
  platform?: NodeJS.Platform;
  /** Read fresh at every spawn. */
  readConfig: (forSpawn?: boolean) => EngineSpawnConfig;
  /** Called only after models.ini is REALLY written for a spawn. Merely reading config for a poll must not count:
   *  a drive plugged in later would never be written into the file and its model would fail to load. */
  onPresetWritten?: (externalModels: readonly ExternalPresetModel[]) => void;
  /** Absolute path of the per-model settings file. */
  presetPath: string;
  /** Awaited before each spawn reads its config (e.g. which files carry MTP heads). Failure is ignored. */
  beforeSpawn?: () => Promise<void>;
  env?: NodeJS.ProcessEnv;   // test override
  fetchImpl?: typeof fetch;  // test override
  readyDeadlineMs?: number;  // default 30_000; first Vulkan init can be slow
  readyPollMs?: number;  // default 250
  idleMs?: number;  // default 25 min
  idleCheckMs?: number;  // default 60s
  modelPollMs?: number;  // idle /models poll cadence
  modelPollLoadingMs?: number;  // cadence while a model loads
  /** Expected load time from past loads on this machine; null = no history. */
  expectedLoadMs?: (modelId: string, sizeBytes: number | null) => number | null;
  /** Where to keep the engine's output. Unset = not kept. */
  logPath?: string;
  /** Test seam: resolve the PID listening on `port` (Linux). Default: ss + /proc scan. */
  pidOnPort?: (port: number) => number | null | Promise<number | null>;
  /** Test seam: resolve a PID's executable path (for the stale-engine reaper).
   *  Default: readlink /proc/<pid>/exe. */
  exeForPid?: (pid: number) => string | null | Promise<string | null>;
  /** Test seams for the preset file. Default: the temp-file + rename writer in
   *  model-presets.ts, and a plain read back. */
  writePresetImpl?: (filePath: string, contents: string) => void;
  readPresetImpl?: (filePath: string) => string;
  /** Test seam: the /proc reader for the loading bar. Supplying one enables that path on any OS. */
  procFs?: ProcFs;
  /** Test seam for listModels' disk scan: the real one is async I/O that fake timers cannot step through. */
  scanCacheImpl?: (cacheDir: string) => Promise<EngineModel[]>;
  /** Complete models in user-added folders, from the in-memory index. NEVER a drive read: listModels runs on the poll. */
  externalModels?: () => readonly EngineModel[];
}

/** The two async reads the loading progress bar needs from /proc. */
export interface ProcFs {
  readFile(filePath: string): Promise<string>;
  readdir(dirPath: string): Promise<string[]>;
}

const realProcFs: ProcFs = {
  readFile: (p) => fs.promises.readFile(p, 'utf8'),
  readdir: (p) => fs.promises.readdir(p),
};

/** Batch size for the full /proc scan: Node's I/O pool has four threads, so hundreds of reads
 *  at once would queue ahead of every other file read in the app. */
const PROC_SCAN_BATCH = 16;

/** VmRSS of the router child loading `modelId`, without blocking. Cheapest first: the known pid, the router's
 *  children, then a batched scan of all of /proc (never per tick: it hitches the app). Every candidate's cmdline
 *  is re-checked, so a reused pid is never reported. */
export async function findModelChildRss(
  modelId: string,
  routerPid: number | undefined,
  knownPid: number | undefined,
  procFs: ProcFs,
): Promise<{ pid: number; bytes: number; readBytes?: number } | undefined> {
  const needle = `/${modelId}.gguf`;
  const tryPid = async (pid: number): Promise<{ pid: number; bytes: number; readBytes?: number } | undefined> => {
    try {
      const cmd = await procFs.readFile(`/proc/${pid}/cmdline`); // NUL-separated
      if (!cmd.includes('--model') || !cmd.includes(needle)) return undefined;
      const status = await procFs.readFile(`/proc/${pid}/status`);
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
      if (!m) return undefined;
      // `rchar` too: GPU builds read weights straight into graphics memory, so VmRSS stays flat (measured on
      // Vulkan, b10665: 0.16 GB through a 31 GB load while rchar reached 30.9 GB). Without /proc/<pid>/io, VmRSS only.
      let readBytes: number | undefined;
      try {
        const io = /rchar:\s+(\d+)/.exec(await procFs.readFile(`/proc/${pid}/io`));
        if (io) readBytes = Number(io[1]);
      } catch { /* unreadable — VmRSS only */ }
      return { pid, bytes: parseInt(m[1], 10) * 1024, readBytes };
    } catch { return undefined; } // raced exit / not ours to read
  };
  if (knownPid !== undefined) {
    const hit = await tryPid(knownPid);
    if (hit) return hit;
  }
  if (routerPid !== undefined) {
    try {
      for (const tid of await procFs.readdir(`/proc/${routerPid}/task`)) {
        let kids: string;
        try { kids = await procFs.readFile(`/proc/${routerPid}/task/${tid}/children`); } catch { continue; }
        for (const kid of kids.split(/\s+/)) {
          if (!/^\d+$/.test(kid)) continue;
          const hit = await tryPid(Number(kid));
          if (hit) return hit;
        }
      }
    } catch { /* router gone, or no children file on this kernel — full scan below */ }
  }
  let pids: string[];
  try { pids = (await procFs.readdir('/proc')).filter((p) => /^\d+$/.test(p)); } catch { return undefined; }
  for (let i = 0; i < pids.length; i += PROC_SCAN_BATCH) {
    const hits = await Promise.all(pids.slice(i, i + PROC_SCAN_BATCH).map((p) => tryPid(Number(p))));
    const hit = hits.find((h) => h !== undefined);
    if (hit) return hit;
  }
  return undefined;
}

// At most 2 resident models: the router's default of 4 can overcommit RAM, and 2 keeps chat/utility
// switching free. Recorded in docs/engine-dependencies.md.
const MODELS_MAX = 2;
// Per-model idle sleep frees memory (status 'sleeping'); the next request wakes it. Finer than the engine-wide
// idle stop (idleMs). Exported so the preset's `[*]` and the no-preset command line share one value.
const SLEEP_IDLE_SECONDS = 900;
/** The command-line options the every-model settings control; the save-time check runs the same list. */
export function speedArgs(speed: Partial<EngineSpeedSettings>): string[] {
  return [
    // Draft-free speculative decoding (measured b10665: a file rewrite 16 → 104 tok/s, novel prose unchanged).
    // Router children inherit it. See docs/engine-dependencies.md.
    ...(speed.speculative !== false ? ['--spec-default'] : []),
    // 8-bit cache. V only for 'both': a quantized V cache is FATAL when flash attention resolves off.
    ...(speed.compress === 'half' || speed.compress === 'both' ? ['--cache-type-k', 'q8_0'] : []),
    ...(speed.compress === 'both' ? ['--cache-type-v', 'q8_0'] : []),
    // An explicit slot count turns the shared pool OFF, giving each reply context / N: `--kv-unified` keeps it.
    ...(speed.parallel ? ['--parallel', String(speed.parallel), '--kv-unified'] : []),
    ...(speed.threads ? ['--threads', String(speed.threads)] : []),
    ...(speed.device ? ['--device', speed.device] : []),
  ];
}
// Crash strike-out: this many crashes in the window → 'error' until the user presses Restart.
const STRIKE_LIMIT = 3;
const STRIKE_WINDOW_MS = 5 * 60_000;
// /models poll cadence. Fast only while loading; idle polling is slow to avoid needless requests, so an
// engine-side sleep or unload can show up to 10 s late (user load/unload emits at once).
const MODEL_POLL_IDLE_MS = 10_000;
const MODEL_POLL_LOADING_MS = 400;

/** PID listening on a localhost port. null = "unknown", never "safe", so it never blocks startup.
 *  Async: `netstat -ano` can take seconds on a busy Windows machine and would freeze every window. */
async function defaultPidOnPort(port: number): Promise<number | null> {
  switch (process.platform) {
    case 'linux': {
      const out = await runTool('ss', ['-ltnp'], 3000);
      const pid = out ? parseSsListenerPid(out, port) : null;
      // ss missing or no match: fall back to /proc.
      return pid ?? pidOnPortViaProc(port);
    }
    case 'darwin': {
      // -nP: no DNS/port-name lookups (fast); -sTCP:LISTEN: listeners only; -F p: PID-only output.
      const out = await runTool('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'p']);
      return out ? parseLsofPid(out) : null;
    }
    case 'win32': {
      const out = await runTool('netstat', ['-ano', '-p', 'tcp']);
      return out ? parseNetstatListenerPid(out, port) : null;
    }
    default:
      return null;
  }
}

function runTool(file: string, args: string[], timeout = 4000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : stdout); // tool missing, non-zero exit, or timeout — all non-fatal (unknown).
    });
  });
}

/** Model section the engine refused (b10665: "… not recognized in preset '<id>'"), or null for `[*]`.
 *  The match is deliberately GREEDY: ids are filenames and may contain quotes. */
export function rejectedPresetModel(engineOutput: string): string | null {
  for (const line of engineOutput.split(/\r?\n/).reverse()) {
    const m = /not recognized in preset '(.+)'/.exec(line);
    if (!m) continue;
    const id = m[1];
    return id && id !== '*' ? id : null;
  }
  return null;
}

/** The router's own report of each model process that ended (status 0 = an ordinary unload). */
export function modelExits(engineOutput: string): { modelId: string; code: number }[] {
  return [...engineOutput.matchAll(/instance name=(.+) exited with status (-?\d+)/g)]
    .map((m) => ({ modelId: m[1], code: Number(m[2]) }));
}

/** Did the router itself kill this model's process (unloaded while loading, or slow to leave)? Its exit
 *  report reads "status 1" then too, exactly like a crash. */
export function wasForceKilled(engineOutput: string, modelId: string): boolean {
  const lines = engineOutput.split(/\r?\n/);
  const exit = `instance name=${modelId} exited`;
  const last = lines.map((l) => l.includes(exit)).lastIndexOf(true);
  const from = lines.slice(0, Math.max(last, 0)).map((l) => l.includes(exit)).lastIndexOf(true) + 1;
  return lines.slice(from, last < 0 ? undefined : last)
    .some((l) => l.includes('force-killing') && l.includes(`name=${modelId} `));
}

/** The engine's OWN sentence, log prefix removed; shown to the user as `lastLoadError`.
 *  Quoted, never paraphrased or replaced with a guessed cause. */
export function presetErrorLine(engineOutput: string): string {
  const line = engineOutput.split(/\r?\n/).reverse()
    .map((l) => l.trim())
    .find((l) => /not recognized in preset '/.test(l)) ?? '';
  return line.replace(/^[\d.]+\s+[A-Z]\s+\S+\s+[^:]*:\s*/, '');
}

/** Like presetErrorLine but for any preset failure, including ones that name no model.
 *  Empty when nothing is recognised, so no cause is invented. */
function presetStartupLine(engineOutput: string): string {
  const line = engineOutput.split(/\r?\n/).reverse()
    .map((l) => l.trim())
    .find((l) => PRESET_FAILURE_PATTERNS.some((re) => re.test(l))) ?? '';
  return line.replace(/^[\d.]+\s+[A-Z]\s+\S+\s+[^:]*:\s*/, '');
}

/** Shared by isPresetStartupFailure and presetStartupLine so the two cannot drift. */
const PRESET_FAILURE_PATTERNS = [
  /not recognized in preset '/,
  /failed to parse server config file/i,
  /preset file does not exist/i,
  /failed to initialize router models/i,
];

/** Did startup die on the preset file? The last pattern is the router's wrapper for any constructor failure, so
 *  reworded errors (e.g. "failed to open server preset file") still match. A false positive costs one spawn. */
export function isPresetStartupFailure(engineOutput: string): boolean {
  return PRESET_FAILURE_PATTERNS.some((re) => re.test(engineOutput));
}

/** `ss -ltnp` → listening PID. Matches the LOCAL address column only, with an exact port. */
export function parseSsListenerPid(stdout: string, port: number): number | null {
  for (const line of stdout.split('\n')) {
    if (!line.includes('LISTEN')) continue;
    const cols = line.trim().split(/\s+/);
    // ss -ltnp columns: State Recv-Q Send-Q Local:Port Peer:Port Process
    const local = cols[3] ?? '';
    const m = local.match(/:(\d+)$/);
    if (m && parseInt(m[1], 10) === port) {
      const p = /pid=(\d+)/.exec(line);
      if (p) return parseInt(p[1], 10);
    }
  }
  return null;
}

/** macOS `lsof -F p` output → PID. With `-F p`, PID lines are `p<pid>`. */
export function parseLsofPid(stdout: string): number | null {
  const line = stdout.split('\n').find((l) => /^p\d+$/.test(l.trim()));
  return line ? parseInt(line.trim().slice(1), 10) : null;
}

/** Windows `netstat -ano -p tcp` → PID of the LISTENING socket on `port`.
 *  Row shape: `  TCP    127.0.0.1:9920    0.0.0.0:0    LISTENING    12345`. */
export function parseNetstatListenerPid(stdout: string, port: number): number | null {
  for (const line of stdout.split('\n')) {
    if (!/LISTENING/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    // cols: [TCP, local, foreign, state, pid]
    if (cols.length >= 5 && cols[1]?.endsWith(`:${port}`)) {
      const pid = parseInt(cols[cols.length - 1], 10);
      if (Number.isFinite(pid)) return pid;
    }
  }
  return null;
}

/** /proc-only port→PID: find the LISTEN socket's inode, then the process holding it. */
async function pidOnPortViaProc(port: number): Promise<number | null> {
  const hex = ':' + port.toString(16).toUpperCase().padStart(4, '0');
  const inode = await listenInodeForPort(hex);
  if (!inode) return null;
  let pids: string[];
  try { pids = await fs.promises.readdir('/proc'); } catch { return null; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let fds: string[];
    try { fds = await fs.promises.readdir(`/proc/${pid}/fd`); } catch { continue; } // perms / raced exit
    for (const fd of fds) {
      try {
        if (await fs.promises.readlink(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`) return parseInt(pid, 10);
      } catch { /* raced fd close */ }
    }
  }
  return null;
}

async function listenInodeForPort(hexPort: string): Promise<string | null> {
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines: string[];
    try { lines = (await fs.promises.readFile(f, 'utf8')).split('\n'); } catch { continue; }
    for (const line of lines.slice(1)) {
      const cols = line.trim().split(/\s+/);
      // cols[1]=local_address (hexIP:hexPort), cols[3]=state ('0A' = LISTEN), cols[9]=inode
      if (cols.length > 9 && cols[1]?.endsWith(hexPort) && cols[3] === '0A') return cols[9];
    }
  }
  return null;
}

/** PID → executable path or image name, so the reaper only kills llama-server.
 *  null = "unknown", never "safe": an unconfirmed process is not killed. */
async function defaultExeForPid(pid: number): Promise<string | null> {
  switch (process.platform) {
    case 'linux':
      try { return await fs.promises.readlink(`/proc/${pid}/exe`); } catch { return null; }
    case 'darwin': {
      const out = await runTool('ps', ['-p', String(pid), '-o', 'comm=']);
      const name = out?.split('\n')[0]?.trim();
      return name || null;
    }
    case 'win32': {
      // Image name only is enough to confirm it is our engine.
      const out = await runTool('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      const m = out && /^"([^"]+)"/.exec(out.trim());
      return m ? m[1] : null;
    }
    default:
      return null;
  }
}

/** How much engine output is kept for explaining a failed load. */
const RECENT_OUTPUT_MAX = 64 * 1024;

/** Signal 0 only asks whether the process exists; it sends nothing. */
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }  // benign: gone, or not ours
}

export const STOPPED_WHILE_STARTING = 'The local engine was stopped while it was starting.';

export class EngineSupervisor extends EventEmitter {
  /** Per-start password: the port is fixed and local, so otherwise any web page or program could use the model.
   *  Passed by environment, not the command line other users can read. The port stays fixed for the reaper. */
  private apiKey: string | null = null;
  private child: ChildProcess | null = null;
  private state: EngineRunState = 'stopped';
  private startPromise: Promise<string> | null = null; // single-flight ensureRunning
  private stopPromise: Promise<void> | null = null;    // single-flight stop (idle/restart)
  private crashTimes: number[] = [];
  private inFlight = 0;
  private lastActivity = Date.now();
  private idleTimer: NodeJS.Timeout | null = null;
  private intentionalShutdown = false;
  // stop() can arrive before the child is spawned; this keeps that start from spawning anyway.
  private stopRequestedDuringStart = false;
  private closed = false; // the app is closing: nothing may start it again
  private modelPollTimer: NodeJS.Timeout | null = null; // per-model /models state poll
  private modelPollDelayMs = 0;  // cadence of the pending timer
  private lastModelSig = '';                             // last emitted (id→state) signature
  // Latest /models reading, for synchronous status() and the idle timer. null = never polled,
  // which status() reports as "not asked yet", not zero.
  private lastPolledModels: EngineModel[] | null = null;
  private loadProgress = new Map<string, number>();      // modelId → max resident bytes seen while loading (monotonic)
  /** modelId → when this load was first seen, for the 'load-timed' report. */
  private loadSeenAt = new Map<string, number>();
  /** modelId → pid last found loading it (skips the search next tick). */
  private loadingPid = new Map<string, number>();
  /** Read counters: a woken model keeps its process, so without a baseline from its last load
   *  the bar would jump to full. */
  private lastReadSeen = new Map<string, { pid: number; read: number }>();
  private readBaselineByPid = new Map<number, number>();
  /** Single-flight per model, so overlapping polls don't stack /proc reads. */
  private rssInFlight = new Map<string, Promise<number | undefined>>();
  /** Bumped by stopModelPoll so a poll still mid-await drops its stale reading. */
  private pollGeneration = 0;
  /** Per-model request counts: "is THIS model busy?" gates a per-model settings apply. */
  private inFlightByModel = new Map<string, number>();
  /** Model ids that actually got a `[section]` in the preset we last wrote. */
  private presetSections = new Set<string>();
  /** The child's startup output, so start() can find the refused model section. */
  private lastStartupOutput = '';
  /** False when the preset was not written or the engine refused it; the Local Models card says so. */
  private presetActive = false;

  /** Why per-model settings are off, in the OS's or engine's own words; null when on or no cause is known. */
  private presetProblemText: string | null = null;

  /** One per supervisor, kept across respawns so a crash and its restart share a file. */
  private readonly engineLog: EngineLog | null;

  constructor(private readonly opts: EngineSupervisorOpts) {
    super();
    this.engineLog = opts.logPath ? openEngineLog(opts.logPath) : null;
  }

  /** Current on-disk config. Never cached. */
  private config(forSpawn = false): EngineSpawnConfig { return this.opts.readConfig(forSpawn); }

  private cacheDir(): string { return this.config().cacheDir; }

  /** True when the running engine is honouring `models.ini`. */
  presetInForce(): boolean { return this.presetActive; }

  /** Why it is not, in the OS's or the engine's own words; null when it is, or
   *  when nothing legible was available. */
  presetProblem(): string | null { return this.presetProblemText; }

  /** In-flight requests naming `modelId`: what says it is safe to re-configure. Session ref-counts
   *  never drop while a chat tab is open. */
  inFlightFor(modelId: string): number { return this.inFlightByModel.get(modelId) ?? 0; }

  /** Of those, the warm-ups loadModel() sends: loading a model is not answering anyone. */
  private warming = new Map<string, number>();

  answeringFor(modelId: string): number { return Math.max(0, this.inFlightFor(modelId) - (this.warming.get(modelId) ?? 0)); }

  status(): EngineRunState { return this.state; }

  /** OpenAI-compatible base URL while running, else null. The /v1 suffix is deliberate:
   *  createOpenAICompatible appends /chat/completions. */
  baseUrl(): string | null {
    return this.state === 'running' ? `http://127.0.0.1:${this.opts.port}/v1` : null;
  }

  /** Root URL for llama-server management endpoints (/health, /models). */
  private rootUrl(): string { return `http://127.0.0.1:${this.opts.port}`; }

  /** True while a reply is streaming. stop() has no in-flight guard, so anything restarting the engine
   *  for the user must check this first or it cuts the answer off. */
  busy(): boolean { return this.inFlight > 0; }

  resetStrikes(): void {
    this.crashTimes = [];
    if (this.state === 'error') this.state = 'stopped';
    this.emit('status-changed');
  }

  /** Set once the manager replaces this supervisor. Whoever still holds it is sent on, so it is never started
   *  again beside its replacement on the same port. */
  private successor: (() => Promise<EngineSupervisor>) | null = null;

  retire(successor: () => Promise<EngineSupervisor>): Promise<void> {
    this.successor = successor;
    return this.stop();
  }

  /** Stop for good (app quit). */
  close(): Promise<void> {
    this.closed = true;
    return this.stop();
  }

  /** Start if needed; resolves the base URL. Single-flight. Errors are plain language (shown in chat). */
  ensureRunning(): Promise<string> {
    if (this.successor) return this.successor().then((s) => s.ensureRunning());
    // WHY: a late request during quit (a title, a summary) would start an engine that outlives the app.
    if (this.closed) return Promise.reject(new Error('The local engine was not started because YouCoded is closing.'));
    // A stopping child still holds the port and looks 'running': wait, then start cleanly.
    if (this.stopPromise) {
      return this.stopPromise.then(() => this.ensureRunning());
    }
    if (this.state === 'running') {
      this.touch();
      return Promise.resolve(this.baseUrl()!);
    }
    // The strikes are for a crash loop, not a life sentence: once the last one is old, try again.
    if (this.state === 'error' && Date.now() - (this.crashTimes.at(-1) ?? 0) >= STRIKE_WINDOW_MS) this.resetStrikes();
    if (this.state === 'error') {
      return Promise.reject(Object.assign(new Error(
        'The local engine keeps crashing, so it was not started again. Restart it here or in Assistant settings → Local models.'
      ), { engineFailure: 'crashed' }));
    }
    if (!this.startPromise) {
      this.stopRequestedDuringStart = false;
      this.startPromise = this.start()
        // engineFailure: the chat card offers Restart engine for it (provider-failure.ts).
        .catch((err: unknown) => { throw err instanceof Error ? Object.assign(err, { engineFailure: 'start' }) : err; })
        .finally(() => { this.startPromise = null; });
    }
    // A start cut short by a replacement is not this caller's failure. Chained here, not on startPromise: stop()
    // awaits that one, and the replacement waits for stop().
    return this.startPromise.catch((err: unknown) => {
      if (this.successor) return this.ensureRunning();
      throw err;
    });
  }

  /** A bad key in ANY preset section stops the whole engine, so: retry without the section the engine names, and
   *  if that also fails boot with no preset (it names only the first bad one; an engine bump can break several).
   *  Per-model settings are lost for that run, reported by presetInForce(). */
  /** Set once the engine refused the chosen graphics chip, for this supervisor's life. */
  private omitDevice = false;

  private async start(): Promise<string> {
    try {
      return await this.attemptStart({});
    } catch (err) {
      // WHY: a stop during startup is not a bad-preset failure; never retry into a new spawn.
      if (this.stopRequestedDuringStart || this.intentionalShutdown) throw err;
      const output = this.lastStartupOutput;
      // A chosen graphics chip that is gone (unplugged) stops the engine: start on the engine's own choice.
      if (!this.omitDevice && /invalid device/i.test(output)) {
        this.omitDevice = true;
        return this.start();
      }
      const rejected = rejectedPresetModel(output);
      if (rejected !== null && this.presetSections.has(rejected)) {
        // The model has no router row to fail on, so this is where its `lastLoadError` comes from.
        this.emit('preset-model-rejected', { modelId: rejected, message: presetErrorLine(output) });
        try {
          return await this.attemptStart({ omitModelId: rejected });
        } catch {
          // Another failure: drop the whole file. Set the reason after the retry above, which cleared it.
          this.presetProblemText = presetStartupLine(this.lastStartupOutput) || null;
          return this.attemptStart({ withoutPreset: true });
        }
      }
      if (isPresetStartupFailure(output)) {
        this.presetProblemText = presetStartupLine(output) || null;
        return this.attemptStart({ withoutPreset: true });
      }
      throw err;
    }
  }

  private async attemptStart(attempt: { omitModelId?: string; withoutPreset?: boolean }): Promise<string> {
    this.intentionalShutdown = false;
    this.state = 'starting';
    this.apiKey = randomBytes(32).toString('hex');
    this.lastStartupOutput = '';
    this.emit('status-changed');
    // Before config(): the preset needs to know which models can use MTP (async header read).
    try { await this.opts.beforeSpawn?.(); } catch { /* spawn with what is known */ }
    const cfg = this.config(true);  // only this read needs external sections (models.ini)
    const fetchImpl = this.authedFetch;
    const readyDeadlineMs = this.opts.readyDeadlineMs ?? 30_000;
    const readyPollMs = this.opts.readyPollMs ?? 250;

    // Router mode exits if --models-dir is MISSING, and a fresh install has none until a download, so create it.
    // An empty router is valid. A real mkdir failure is reported as itself.
    try {
      fs.mkdirSync(cfg.cacheDir, { recursive: true });
    } catch (err) {
      this.state = 'stopped';
      this.emit('status-changed');
      throw new Error(
        `The local engine's model folder could not be created at ${cfg.cacheDir}: ${(err as Error).message}`
      );
    }

    // An earlier run's engine can outlive the app and hold our fixed port; kill it if it is the one
    // this copy recorded. With no port→PID tool this is a no-op.
    await this.reapStaleEngineOnPort();

    // Rewritten before every spawn (read once, at startup). null = unusable, or a recovery boot without it.
    const presetPath = attempt.withoutPreset ? null : this.preparePreset(cfg, attempt.omitModelId);
    this.presetActive = presetPath !== null;

    // A stop that arrived while preparing must win.
    if (this.stopRequestedDuringStart || this.closed) {
      this.state = 'stopped';
      this.emit('status-changed');
      throw new Error(STOPPED_WHILE_STARTING);
    }

    const speed = cfg.speed ?? {};
    const child = spawn(
      this.opts.binaryPath,
      [
        '--host', '127.0.0.1', '--port', String(this.opts.port),
        '--no-webui',
        // Tool calling requires --jinja.
        '--jinja',
        // Required to DISCOVER dropped GGUFs (LLAMA_CACHE alone does not; without it every send 400s).
        '--models-dir', cfg.cacheDir,
        '--models-max', String(MODELS_MAX),
        // Without this, any new request clears idle slots into a RAM copy that hybrid Qwen3.5/3.8 never restore
        // (measured b10665: 35.6 s re-read vs 0.8 s). Idle slots are purged only when memory is needed. See slot-pins.ts.
        '--no-cache-idle-slots',
        ...speedArgs(this.omitDevice ? { ...speed, device: null } : speed),
        // Context and auto-sleep live in the preset's `[*]`: command-line args OVERRIDE every preset. They are
        // passed here only on a boot with no usable preset.
        ...(presetPath !== null
          ? ['--models-preset', presetPath]
          : ['--sleep-idle-seconds', String(cfg.sleepIdleSeconds ?? SLEEP_IDLE_SECONDS),
             '-c', String(cfg.contextSize)]),
      ],
      {
        // LLAMA_CACHE only affects llama-server's unused -hf downloads. LLAMA_API_KEY = --api-key; the router
        // passes it to model children (measured b10665).
        env: { ...scrubAppOnlyEnv({ ...process.env }), ...(this.opts.env ?? {}), LLAMA_CACHE: cfg.cacheDir, LLAMA_API_KEY: this.apiKey },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    this.child = child;
    // WHY: the app can exit while a stop is still waiting on an engine that hung; take it down with the process.
    const killAtAppExit = () => { child.kill('SIGKILL'); };
    process.once('exit', killAtAppExit);
    const gone = () => { process.removeListener('exit', killAtAppExit); };
    child.once('exit', gone);
    child.once('error', gone); // a program that never launched emits no 'exit'

    // Keep a bounded output tail to report the real startup failure. This also drains both pipes;
    // an unread pipe can stall the child.
    const MAX_OUTPUT_TAIL = 4000;
    let outputTail = '';
    this.engineLog?.begin(child.spawnargs ?? []);
    this.recentOutput = '';
    let partLine = '';
    const collect = (buf: Buffer) => {
      const text = buf.toString('utf8');
      const lines = (partLine + text).split('\n');
      partLine = lines.pop() ?? '';
      outputTail = (outputTail + text).slice(-MAX_OUTPUT_TAIL);
      // Longer tail: a failed LOAD prints its reason here while the router's 500 gives none.
      this.recentOutput = (this.recentOutput + text).slice(-RECENT_OUTPUT_MAX);
      this.engineLog?.write(buf);
      // Only while serving: a stop takes its model processes with it.
      if (this.state === 'running' && !this.intentionalShutdown) {
        for (const exit of modelExits(lines.join('\n'))) this.emit('model-exit', exit);
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    let exitedDuringStartup = false;
    const startupExitListener = () => { exitedDuringStartup = true; };
    child.once('exit', startupExitListener);

    // A program that cannot launch emits 'error', never 'exit', and unhandled it crashes the app.
    // Stays attached for the child's life.
    let spawnError = '';
    child.on('error', (err) => {
      spawnError = err?.message ?? String(err);
      exitedDuringStartup = true;
    });

    // Recorded now, not once ready, so an app that dies mid-start still leaves a findable engine.
    const previousRecord = await this.recordedPid();
    await this.recordPid(child.pid);

    const deadline = Date.now() + readyDeadlineMs;
    while (Date.now() < deadline && !exitedDuringStartup) {
      try {
        const res = await fetchImpl(`${this.rootUrl()}/health`, { method: 'GET' });
        // /health "ok" is not proof it is OUR child: an orphan on the port answers too, and adopting it
        // would count its death as our crash.
        if (res.ok && await this.isOurChildOnPort(child)) {
          this.state = 'running';
          this.touch();
          child.off('exit', startupExitListener);
          child.on('exit', (code) => this.onExit(code));
          this.armIdleTimer();
          this.startModelPoll();
          this.emit('status-changed');
          return this.baseUrl()!;
        }
      } catch { /* not reachable yet — keep polling */ }
      await new Promise((r) => setTimeout(r, readyPollMs));
    }

    child.kill();
    this.child = null;
    // A leftover we failed to spot may still hold the port: its record must survive this failed start.
    if (previousRecord != null && isAlive(previousRecord)) await this.recordPid(previousRecord);
    this.state = 'stopped';
    this.emit('status-changed');
    // start() reads this to see whether the preset was at fault.
    this.lastStartupOutput = outputTail;
    // We ended it: its exit says nothing about the engine.
    if (this.intentionalShutdown) throw new Error(STOPPED_WHILE_STARTING);
    if (exitedDuringStartup) {
      // The child's own output names the cause; stay non-committal only if it was silent.
      const detail = outputTail.trim();
      if (spawnError && !detail) {
        throw new Error(`The local engine could not be launched: ${spawnError}`);
      }
      throw new Error(
        detail
          ? engineStartupMessage(detail)
          : 'The local engine exited during startup without any output.'
      );
    }
    throw new Error(`The local engine did not start within ${Math.round(readyDeadlineMs / 1000)} seconds.`);
  }

  /** Write `models.ini`; returns its path, or null if it could not be written or read back. Never point the engine
   *  at a missing file (that is fatal). Rewritten every spawn: a dev instance and the built app share ~/.youcoded. */
  private preparePreset(cfg: EngineSpawnConfig, omitModelId?: string): string | null {
    const filePath = this.opts.presetPath;
    const write = this.opts.writePresetImpl ?? writePresetFile;
    const read = this.opts.readPresetImpl ?? ((p: string) => fs.readFileSync(p, 'utf8'));
    try {
      // Only ids on disk: any other section becomes an unremovable GHOST row in GET /models.
      const modelIds = scanGgufCache(cfg.cacheDir)
        .map((m) => m.id)
        .filter((id) => id !== omitModelId);
      const contents = renderPresetFile({
        contextSize: cfg.contextSize,
        sleepIdleSeconds: cfg.sleepIdleSeconds ?? SLEEP_IDLE_SECONDS,
        chunk: cfg.speed?.chunk,
        makerSampling: cfg.makerSampling,
        modelIds,
        settings: cfg.models ?? null,
        mtpModelIds: new Set(cfg.mtpModelIds ?? []),
        speculative: cfg.speed?.speculative !== false,
        // The retry may drop an external model's section too.
        externalModels: (cfg.externalModels ?? []).filter((m) => m.id !== omitModelId),
      });
      write(filePath, contents);
      this.opts.onPresetWritten?.((cfg.externalModels ?? []).filter((m) => m.id !== omitModelId));
      // Not byte-for-byte: another instance may have rewritten it, which is equally valid.
      if (!read(filePath).trim()) {
        this.presetProblemText = `The settings file at ${filePath} was empty when the app read it back.`;
        return null;
      }
      // Read sections from the rendered file, so the retry only drops ones that exist.
      this.presetSections = new Set(
        [...contents.matchAll(/^\[(.+)\]$/gm)].map((m) => m[1]).filter((id) => id !== '*')
      );
      this.presetProblemText = null;
      return filePath;
    } catch (err: any) {
      // The engine still starts without per-model settings; keep the OS's own message for the card.
      this.presetSections = new Set();
      this.presetProblemText = err?.message ? String(err.message) : null;
      return null;
    }
  }

  /** Is our port's listener the child we spawned? Rejects only a confidently foreign listener;
   *  unknown counts as yes. */
  private async isOurChildOnPort(child: ChildProcess): Promise<boolean> {
    if (child.pid == null) return true;  // not assigned yet
    const pid = await this.pidOnOurPort();
    if (pid == null) return true;  // unknown: don't block
    return pid === child.pid;
  }

  /** Kill an earlier run's engine on our port: the recorded pid, or an abandoned one of this copy's.
   *  Another copy's engine or the person's own must never be stopped. */
  private async reapStaleEngineOnPort(): Promise<void> {
    const pid = await this.pidOnOurPort();
    if (pid == null) return;
    if (this.child && this.child.pid === pid) return;  // our own live child
    let exe: string | null = null;
    try { exe = await (this.opts.exeForPid ?? defaultExeForPid)(pid); } catch { return; }
    if (exe == null || !exe.includes('llama-server')) return;  // pid reused by another program
    const starter = await this.starterOf(pid);
    if (pid === await this.recordedPid()) {
      if (starter === 'living') return;  // a running copy of this profile is using it
    } else if (starter !== 'gone' || !await this.isFromOurFolderAndPort(pid, exe)) return;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone / not ours to kill */ }
  }

  /** Is whoever started `pid` still running? Linux only: elsewhere, and when unreadable, 'unknown'. */
  private async starterOf(pid: number): Promise<'living' | 'gone' | 'unknown'> {
    if ((this.opts.platform ?? process.platform) !== 'linux') return 'unknown';
    const procFs = this.opts.procFs ?? realProcFs;
    let parent: number;
    try {
      parent = Number(/^PPid:\s+(\d+)/m.exec(await procFs.readFile(`/proc/${pid}/status`))?.[1]);
    } catch { return 'unknown'; }  // benign: the caller decides what not knowing means
    if (!parent) return 'unknown';
    if (parent === 1 || parent === process.pid) return 'gone';  // handed to init, or a child we lost track of
    // An orphan can also be handed to the user's session manager; a living app or shell protects it.
    try {
      const [program, ...rest] = (await procFs.readFile(`/proc/${parent}/cmdline`)).split('\0');
      return path.basename(program) === 'systemd' && rest.includes('--user') ? 'gone' : 'living';
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown';
    }
  }

  /** An unrecorded engine (an older version's) must also run from our engine folder, on our port. */
  private async isFromOurFolderAndPort(pid: number, exe: string): Promise<boolean> {
    const root = this.opts.engineRoot;
    if (!root) return false;
    try {
      // /proc reports the resolved program path, so a symlinked profile folder must be resolved too.
      const realRoot = await fs.promises.realpath(root).catch(() => root);
      if (!exe.startsWith(realRoot + path.sep)) return false;
      const args = (await (this.opts.procFs ?? realProcFs).readFile(`/proc/${pid}/cmdline`)).split('\0');
      const flag = args.indexOf('--port');
      return flag >= 0 && args[flag + 1] === String(this.opts.port);
    } catch {
      return false;  // benign: unreadable, so the engine is left running and the port conflict is reported
    }
  }

  private async recordPid(pid: number | undefined): Promise<void> {
    if (!this.opts.pidFilePath || pid == null) return;
    // Without the record a leftover engine is left running; the next start then reports the port conflict.
    try { await fs.promises.writeFile(this.opts.pidFilePath, String(pid)); } catch { /* benign: see above */ }
  }

  private async recordedPid(): Promise<number | null> {
    if (!this.opts.pidFilePath) return null;
    try { return Number(await fs.promises.readFile(this.opts.pidFilePath, 'utf8')) || null; } catch { return null; }
  }

  /** Who listens on our port; null = unknown (a lookup that throws counts as unknown). */
  private async pidOnOurPort(): Promise<number | null> {
    try { return await (this.opts.pidOnPort ?? defaultPidOnPort)(this.opts.port); } catch { return null; }
  }

  private onExit(code: number | null): void {
    const wasRunning = this.state === 'running';
    this.child = null;
    this.disarmIdleTimer();
    const lastModels = this.lastPolledModels;
    this.stopModelPoll();
    this.emitAllUnloaded(lastModels, this.intentionalShutdown || !wasRunning ? undefined : 'The local engine stopped unexpectedly.');
    if (this.intentionalShutdown) { this.state = 'stopped'; this.emit('status-changed'); return; }
    if (!wasRunning) return;
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < STRIKE_WINDOW_MS);
    this.crashTimes.push(now);
    // Below the limit, restart is LAZY: the next ensureRunning respawns.
    this.state = this.crashTimes.length >= STRIKE_LIMIT ? 'error' : 'stopped';
    this.emit('status-changed');
    this.emit('crashed', { exitCode: code });
  }

  /** Single-flight: idle timer, restart and quit share one teardown; ensureRunning awaits it. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    // Log writes are async: "stop() resolved" must mean nothing more lands in the engine folder.
    this.stopPromise = this._stop().finally(() => this.engineLog?.close()).finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  private async _stop(): Promise<void> {
    this.disarmIdleTimer();
    // Read before the poll teardown clears it; onExit then sees null and does not announce twice.
    const lastModels = this.lastPolledModels;
    this.stopModelPoll();
    this.emitAllUnloaded(lastModels);
    if (!this.child && this.startPromise) {
      // A start with no child yet: tell it to stand down and wait, so no engine appears later.
      this.stopRequestedDuringStart = true;
      try { await this.startPromise; } catch { /* benign: the start was told to stop, its error is expected */ }
    }
    if (!this.child) {
      if (this.state !== 'error') this.state = 'stopped';
      return;
    }
    this.intentionalShutdown = true;
    const child = this.child;
    // llama-server can ignore or stall on TERM, leaving an orphan on our port, so escalate to KILL.
    // Bounded (~3s) so a wedged child can't hang quit.
    child.kill('SIGTERM');
    const exited = await this.waitForExit(child, 1_500);
    if (!exited) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      await this.waitForExit(child, 1_500);
    }
    this.child = null;
    this.state = 'stopped';
    this.emit('status-changed');
  }

  /** True if `child` exits within `ms`; the timer is unref'd. */
  private waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (exited: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve(exited); } };
      child.once('exit', () => finish(true));
      const timer = setTimeout(() => finish(false), ms);
      timer.unref?.();
    });
  }

  private touch(): void { this.lastActivity = Date.now(); }

  private armIdleTimer(): void {
    this.disarmIdleTimer();
    const checkMs = this.opts.idleCheckMs ?? 60_000;
    this.idleTimer = setInterval(() => {
      if (this.state !== 'running') return;
      if (this.inFlight > 0) return;  // never stop mid-stream
      // This stops the WHOLE engine, which would drop a "keep loaded" model.
      if (this.hasKeepLoadedResident()) return;
      // The whole-engine stop must not undercut the sleep time the user chose.
      let sleep = SLEEP_IDLE_SECONDS;
      try { sleep = this.config().sleepIdleSeconds ?? SLEEP_IDLE_SECONDS; } catch { /* unreadable: the default */ } // benign: the idle timer only needs a sleep time
      if (sleep < 0 && this.lastPolledModels?.some((m) => m.state === 'loaded')) return;
      const idleMs = this.opts.idleMs ?? Math.max(25 * 60_000, (sleep + 600) * 1000);
      if (Date.now() - this.lastActivity < idleMs) return;
      // Transparent: the next send's ensureRunning restarts it.
      void this.stop();
    }, checkMs);
    this.idleTimer.unref?.();
  }

  private disarmIdleTimer(): void {
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
  }

  /** Is a keep-loaded model resident? Uses polled rows, so an evicted one doesn't hold the engine open. */
  private hasKeepLoadedResident(): boolean {
    // Runs in a timer, and readConfig rethrows I/O errors (EACCES, EIO): uncaught, that would kill the app.
    let settings: EngineSpawnConfig['models'];
    try { settings = this.config().models; } catch { return false; }
    if (!settings) return false;
    for (const m of this.lastPolledModels ?? []) {
      if (m.state !== 'loaded' && m.state !== 'loading') continue;
      // Own-property only: ids are FILENAMES (`constructor.gguf` is possible).
      if (!Object.prototype.hasOwnProperty.call(settings, m.id)) continue;
      if ((settings as Record<string, Partial<ModelSettings>>)[m.id]?.keepLoaded === true) return true;
    }
    return false;
  }

  /** fetch with the engine password; EVERY engine request goes through it (plain fetch gets 401).
   *  Safe while stopped. */
  authedFetch: typeof fetch = (input: any, init?: any) => {
    const base = this.opts.fetchImpl ?? fetch;
    if (!this.apiKey) return base(input, init);
    const headers = new Headers(init?.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${this.apiKey}`);
    return base(input, { ...(init ?? {}), headers });
  };

  /** fetch for the local provider: holds inFlight until the body is fully read, errored or cancelled,
   *  and touches activity per chunk, so idle shutdown never cuts a stream. */
  trackedFetch: typeof fetch = async (input: any, init?: any) => {
    this.touch();
    this.inFlight++;
    // Per-model count, so a settings apply can wait for THIS model to go quiet.
    const modelId = requestModelId(init);
    if (modelId) this.inFlightByModel.set(modelId, (this.inFlightByModel.get(modelId) ?? 0) + 1);
    // Waking a model: poll now so the loading strip shows; delayed so the router already says 'loading'.
    if (modelId && this.lastPolledModels?.find((m) => m.id === modelId)?.state !== 'loaded') {
      setTimeout(() => { if (this.state === 'running') this.nudgeModelPoll(); }, 250).unref?.();
    }
    const releaseModel = () => {
      if (!modelId) return;
      const next = (this.inFlightByModel.get(modelId) ?? 1) - 1;
      if (next > 0) this.inFlightByModel.set(modelId, next);
      else this.inFlightByModel.delete(modelId);  // no 0 rows
    };
    let res: Response;
    try {
      res = await this.authedFetch(input, init);
    } catch (e) {
      this.inFlight--; releaseModel(); this.touch();
      throw e;
    }
    if (!res.body) { this.inFlight--; releaseModel(); this.touch(); return res; }
    let released = false;
    const release = () => {
      if (!released) { released = true; this.inFlight--; releaseModel(); this.touch(); }
    };
    // A caller may abandon a body without cancelling, so its abort signal releases the hold. No timer or GC
    // hook: a long prefill sends nothing for minutes.
    const sig: AbortSignal | undefined = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    if (sig) {
      if (sig.aborted) release();
      else sig.addEventListener('abort', release, { once: true });
    }
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const self = this;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { release(); controller.close(); return; }
          self.touch();  // progress counts as activity
          controller.enqueue(value);
        } catch (e) {
          release();
          controller.error(e);
        }
      },
      cancel(reason) {
        release();  // aborts must release the hold
        return reader.cancel(reason);
      },
    });
    return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  /** Running: GET /models unioned with a disk scan; stopped: scan only (loaded:false). **Listed is not
   *  servable**: a disk-only row 400s until ensureServable(). The /models schema is untrusted: parse defensively
   *  (shape pinned in test-engine/probe-models.mjs). */
  async listModels(): Promise<EngineModel[]> {
    // Async scan: a sync one would stat the cache folder on the main thread every poll.
    const scanOwn = this.opts.scanCacheImpl ?? scanGgufCacheAsync;
    // Added folders aren't in the cache dir; merged from the in-memory index. Own ids win.
    const scan = async (dir: string): Promise<EngineModel[]> => {
      const own = await scanOwn(dir);
      const ownIds = new Set(own.map((m) => m.id));
      return [...own, ...(this.opts.externalModels?.() ?? []).filter((m) => !ownIds.has(m.id))];
    };
    if (this.state !== 'running') return await scan(this.cacheDir());
    try {
      const res = await this.authedFetch(`${this.rootUrl()}/models`, { method: 'GET' });
      if (!res.ok) return await scan(this.cacheDir());
      const payload: any = await res.json();
      const rows: any[] = Array.isArray(payload?.data) ? payload.data
        : Array.isArray(payload?.models) ? payload.models
        : Array.isArray(payload) ? payload : [];
      // /models rows carry no size; take it from the scan.
      const scanned = await scan(this.cacheDir());
      const sizeById = new Map<string, number | null>();
      for (const m of scanned) sizeById.set(m.id, m.sizeBytes);
      const out: EngineModel[] = [];
      for (const row of rows) {
        const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : null;
        if (!id) continue;  // skip malformed
        // --models-dir lists one row per FILE; parts 2..N of a split GGUF can only 500, so drop them.
        if (isFollowerPart(id)) continue;
        // status is an object ({value}) in b9992+, but accept a bare string too.
        const statusValue = typeof row?.status === 'object' && row?.status
          ? row.status.value : row?.status;
        const state = mapModelState(statusValue);
        // `architecture.input_modalities` (b10665): ["text"] or ["text","image"]. If unreadable leave it UNSET:
        // a guessed "text only" silently drops the user's attached image.
        const architecture = typeof row?.architecture === 'object' && row?.architecture ? row.architecture : null;
        const rawModalities = architecture?.input_modalities;
        const inputModalities = Array.isArray(rawModalities) && rawModalities.every((x: unknown) => typeof x === 'string')
          ? (rawModalities as string[]) : undefined;
        out.push({
          id,
          sizeBytes: typeof row?.size === 'number' ? row.size
            : (sizeById.has(id) ? sizeById.get(id)! : null),
          loaded: state === 'loaded',
          state,
          ...(inputModalities ? { inputModalities } : {}),
        });
      }
      // Union in the disk scan: the router discovers only at boot. Router rows win (live state).
      // LISTED IS NOT SERVABLE: a disk-only row 400s until ensureServable().
      const routerIds = new Set(out.map((m) => m.id));
      for (const m of scanned) {
        if (!routerIds.has(m.id)) out.push(m);
      }
      return out;
    } catch {
      return await scan(this.cacheDir());  // engine died mid-call
    }
  }

  // ---- router rescan ----------------------------------------------------
  // The router scans --models-dir only at boot (or after its own downloads, and ours are app-side). Only
  // `GET /models?reload=1` rescans (verified at b9992); upstream README's "restart required" is stale.

  /** Single-flight: many sessions picking a new model cause ONE rescan. */
  private refreshPromise: Promise<Set<string> | null> | null = null;

  /** Router-known ids (`reload` rescans first). null = "don't know", NEVER "empty": sends are gated on it. */
  private async routerModelIds(reload: boolean): Promise<Set<string> | null> {
    if (this.state !== 'running') return null;
    try {
      const url = `${this.rootUrl()}/models${reload ? '?reload=1' : ''}`;
      const res = await this.authedFetch(url, { method: 'GET' });
      if (!res.ok) return null;
      const payload: any = await res.json();
      const rows: any[] = Array.isArray(payload?.data) ? payload.data
        : Array.isArray(payload?.models) ? payload.models
        : Array.isArray(payload) ? payload : [];
      const ids = new Set<string>();
      for (const row of rows) {
        const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : null;
        if (id) ids.add(id);
      }
      return ids;
    } catch {
      return null;
    }
  }

  /** The ROUTER's residency for one model (plain GET, no reload), or null if undeterminable. Unlike listModels it
   *  never degrades to 'unloaded': "Add vision" renames the file and must not do so while it is open. Unknown status
   *  is null; a model the router doesn't list is 'unloaded'. */
  async routerModelState(modelId: string): Promise<EngineModelState | null> {
    if (this.state !== 'running') return null;
    try {
      const res = await this.authedFetch(`${this.rootUrl()}/models`, { method: 'GET' });
      if (!res.ok) return null;
      const payload: any = await res.json();
      const rows: any[] = Array.isArray(payload?.data) ? payload.data
        : Array.isArray(payload?.models) ? payload.models
        : Array.isArray(payload) ? payload : [];
      for (const row of rows) {
        const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : null;
        if (id !== modelId) continue;
        // Object (b10665) or bare string; anything else is "don't know".
        const statusValue = typeof row?.status === 'object' && row?.status ? row.status.value : row?.status;
        return statusValue === 'loaded' || statusValue === 'loading'
          || statusValue === 'sleeping' || statusValue === 'unloaded'
          ? statusValue as EngineModelState : null;
      }
      return 'unloaded';
    } catch {
      return null;
    }
  }

  /** Rescan --models-dir after a download or delete. NEVER from the poll: a rescan is a WRITE that unloads
   *  models whose source changed or vanished. Pinned by "the background model poll NEVER sends reload=1". */
  async refreshModels(): Promise<void> {
    if (this.state !== 'running') return;  // next boot scans anyway
    await this.rescanOnce();
    void this.emitModelsIfChanged();  // show the new row promptly
  }

  private rescanOnce(): Promise<Set<string> | null> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.routerModelIds(true)
      .finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  /** Can the router actually SERVE `modelId`? Rescans once if missing. FAILS OPEN (true) when stopped or the
   *  router can't answer, so false always means the router listed its models and this one was absent. */
  async ensureServable(modelId: string): Promise<boolean> {
    if (this.state !== 'running') return true;  // a fresh boot scans the dir
    const known = await this.routerModelIds(false);
    if (known === null) return true;  // unreachable: don't block
    if (known.has(modelId)) return true;
    const rescanned = await this.rescanOnce();
    if (rescanned === null) return true;
    return rescanned.has(modelId);
  }

  // ---- per-model state polling (drives the UI's load/sleep/unload signals) --

  /** Poll while running and emit 'models-changed' on change (llama-server has no push channel). Fast while a
   *  model loads, slow otherwise. */
  private startModelPoll(): void {
    this.stopModelPoll();
    void this.emitModelsIfChanged().finally(() => { if (this.state === 'running') this.scheduleModelPoll(); });
  }

  /** Arm the next poll, replacing any pending one. */
  private scheduleModelPoll(): void {
    if (this.modelPollTimer) { clearTimeout(this.modelPollTimer); this.modelPollTimer = null; }
    const loading = this.loadProgress.size > 0;
    const delay = loading ? (this.opts.modelPollLoadingMs ?? MODEL_POLL_LOADING_MS) : (this.opts.modelPollMs ?? MODEL_POLL_IDLE_MS);
    this.modelPollDelayMs = delay;
    this.modelPollTimer = setTimeout(() => {
      this.modelPollTimer = null;
      void this.emitModelsIfChanged().finally(() => {
        if (this.state === 'running') this.scheduleModelPoll();
      });
    }, delay);
    this.modelPollTimer.unref?.();
  }

  /** Emit now after a load/unload; if a load started under an idle-cadence timer, re-arm it fast,
   *  or the progress bar freezes until that timer fires. */
  private nudgeModelPoll(): void {
    void this.emitModelsIfChanged().finally(() => {
      if (this.state !== 'running' || !this.modelPollTimer) return;
      const loadingMs = this.opts.modelPollLoadingMs ?? MODEL_POLL_LOADING_MS;
      if (this.loadProgress.size > 0 && this.modelPollDelayMs !== loadingMs) this.scheduleModelPoll();
    });
  }

  private stopModelPoll(): void {
    if (this.modelPollTimer) { clearTimeout(this.modelPollTimer); this.modelPollTimer = null; }
    this.lastModelSig = '';

    this.loadProgress.clear();
    this.loadSeenAt.clear();
    this.loadingPid.clear();
    this.lastReadSeen.clear();
    this.readBaselineByPid.clear();
    this.pollGeneration += 1;
    // Back to "not asked yet".
    this.lastPolledModels = null;
  }

  /** Bytes held by `loaded` models, or undefined if not polled yet. `sleeping` rows count nothing (their weights
   *  are freed). Unknown sizes add nothing, so it only ever understates. */
  loadedModelsBytes(): number | undefined {
    if (this.lastPolledModels === null) return undefined;
    return sumLoadedModelBytes(this.lastPolledModels);
  }

  /** Latest reading (null = none). Public so a chat opening on an unchanging model can learn its state. */
  latestModels(): EngineModel[] | null { return this.lastPolledModels; }

  /** Announce all unloaded, or a chat whose last news was 'loading' keeps its strip forever.
   *  Takes the reading from just before poll teardown. `why` marks the models that were in memory. */
  private emitAllUnloaded(last: EngineModel[] | null, why?: string): void {
    if (!last?.length) return;
    this.emit('models-changed', last.map((m) => ({
      ...m, state: 'unloaded' as const, loaded: false, loadedBytes: undefined,
      ...(why && m.state !== 'unloaded' ? { unloadReason: why } : {}),
    })));
  }

  /** Compute the live model set (with load progress) and emit if it changed. */
  private async emitModelsIfChanged(): Promise<void> {
    if (this.state !== 'running') return;
    let models: EngineModel[];
    const generation = this.pollGeneration;
    try { models = await this.listModels(); } catch { return; }
    // Await all memory lookups before touching shared state.
    const rssById = new Map<string, number | undefined>(await Promise.all(
      models.filter((m) => m.state === 'loading')
        .map(async (m) => [m.id, await this.residentBytesForModel(m.id)] as const),
    ));
    // A stale reading would leave a phantom "loading" entry holding the next run at the fast cadence.
    if (generation !== this.pollGeneration) return;
    for (const m of models) {
      if (m.state === 'loading') {
        // Hold the max: Vulkan drops RSS once weights move to VRAM.
        const rss = rssById.get(m.id) ?? 0;
        const maxRss = Math.max(this.loadProgress.get(m.id) ?? 0, rss);
        this.loadProgress.set(m.id, maxRss);
        if (maxRss > 0) m.loadedBytes = m.sizeBytes ? Math.min(maxRss, m.sizeBytes) : maxRss;
        if (!this.loadSeenAt.has(m.id)) this.loadSeenAt.set(m.id, Date.now());
        // No measured bytes (Windows, macOS, hidden /proc): estimate from past loads.
        if (maxRss <= 0) {
          const expected = this.opts.expectedLoadMs?.(m.id, m.sizeBytes) ?? null;
          if (expected) m.loadExpectedMs = expected;
        }
      } else {
        // Report a finished load's duration for the next estimate.
        const seenAt = this.loadSeenAt.get(m.id);
        if (seenAt !== undefined) {
          this.loadSeenAt.delete(m.id);
          if (m.state === 'loaded') this.emit('load-timed', { modelId: m.id, sizeBytes: m.sizeBytes, ms: Date.now() - seenAt });
        }
        this.loadProgress.delete(m.id);  // not loading: drop tracker
        this.loadingPid.delete(m.id);
        // Baseline for this pid's next load (wake from sleep).
        const seen = this.lastReadSeen.get(m.id);
        if (seen) { this.readBaselineByPid.set(seen.pid, seen.read); this.lastReadSeen.delete(m.id); }
      }
    }
    // Recorded on every poll: status() and the idle timer need a current answer, changed or not.
    this.lastPolledModels = models;
    const sig = models.map((m) => `${m.id}:${m.state}:${m.loadedBytes ?? ''}:${m.loadExpectedMs ?? ''}`).sort().join('|');
    if (sig !== this.lastModelSig) { this.lastModelSig = sig; this.emit('models-changed', models); }
  }

  /** Bytes brought in by the loading child: max of VmRSS (RAM load) and bytes read since the load began (GPU load).
   *  Linux only. `--model …/<id>.gguf` appears only in the child's cmdline, not the router's. */
  private residentBytesForModel(modelId: string): Promise<number | undefined> {
    if (!this.opts.procFs && process.platform !== 'linux') return Promise.resolve(undefined);
    const running = this.rssInFlight.get(modelId);
    if (running) return running;
    const generation = this.pollGeneration;
    const lookup = findModelChildRss(
      modelId, this.child?.pid ?? undefined, this.loadingPid.get(modelId), this.opts.procFs ?? realProcFs,
    ).then((hit) => {
      if (!hit) return undefined;
      // Only for the run that found it (a stop clears the map).
      if (generation === this.pollGeneration) {
        this.loadingPid.set(modelId, hit.pid);
        if (hit.readBytes !== undefined) this.lastReadSeen.set(modelId, { pid: hit.pid, read: hit.readBytes });
      }
      // VmRSS covers CPU/mmap loads; bytes read covers GPU loads.
      const read = hit.readBytes === undefined ? 0 : Math.max(0, hit.readBytes - (this.readBaselineByPid.get(hit.pid) ?? 0));
      return Math.max(hit.bytes, read);
    }, () => undefined).finally(() => { this.rssInFlight.delete(modelId); });
    this.rssInFlight.set(modelId, lookup);
    return lookup;
  }

  /** Best-effort unload when the last session on a model goes away; idle sleep frees it anyway. */
  async unloadModel(modelId: string): Promise<void> {
    if (this.state !== 'running') return;
    try {
      await this.authedFetch(`${this.rootUrl()}/models/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
      });
    } catch { /* best-effort */ }
    this.nudgeModelPoll();
  }

  /** Resident memory of the process serving `modelId`; undefined where it cannot be read (not Linux). */
  async modelMemoryBytes(modelId: string): Promise<number | undefined> {
    if (!this.opts.procFs && process.platform !== 'linux') return undefined;
    const hit = await findModelChildRss(modelId, this.child?.pid ?? undefined, undefined, this.opts.procFs ?? realProcFs);
    return hit?.bytes;
  }

  /** Recent engine output, for explaining a failed model load (load-failure.ts). */
  loadFailureOutput(): string { return this.recentOutput; }
  private recentOutput = '';

  /** Make a model resident. The warm-up is NOT awaited; the poll tracks progress. Via trackedFetch so it
   *  counts as activity and is never reaped mid-load. */
  async loadModel(modelId: string, slot?: number): Promise<void> {
    const base = await this.ensureRunning(); // http://127.0.0.1:port/v1
    // Replaced meanwhile: the warm-up belongs to the replacement, which holds the password.
    if (this.successor) return (await this.successor()).loadModel(modelId, slot);
    // The outcome is emitted: /models rows carry no failure text. Engine words are passed raw.
    this.warming.set(modelId, (this.warming.get(modelId) ?? 0) + 1);
    void this.trackedFetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false, ...slotField(slot) }),
    }).then(async (res: Response) => {
      let body = '';
      // Consume the body even on success: trackedFetch holds inFlight until then, which would block
      // settings changes and idle shutdown. An unreadable body must not mask the HTTP status.
      try { const t = await res.text(); if (!res.ok) body = t; } catch { body = ''; }
      this.emit('model-load-result', { modelId, ok: res.ok, status: res.status, body });
    }).catch((e: any) => {
      this.emit('model-load-result', {
        modelId, ok: false, status: null, body: (e?.message ?? String(e)).trim(),
      });
    }).finally(() => {
      const left = (this.warming.get(modelId) ?? 1) - 1;
      if (left > 0) this.warming.set(modelId, left);
      else this.warming.delete(modelId);
    });
    // Show 'loading' promptly.
    this.nudgeModelPoll();
  }

  /** Emit a fresh models-changed on demand. */
  async pollModelsNow(): Promise<void> {
    await this.emitModelsIfChanged();
  }
}

/** Sum of `sizeBytes` over `loaded` rows (not sleeping). */
function sumLoadedModelBytes(models: EngineModel[]): number {
  let total = 0;
  for (const m of models) {
    if (m.state !== 'loaded') continue;
    if (typeof m.sizeBytes === 'number' && m.sizeBytes > 0) total += m.sizeBytes;
  }
  return total;
}

/** The `model` in an OpenAI-style JSON body, or null. An uncounted request lets a settings apply land mid-reply:
 *  safe while every chat body is a JSON string; a stream or Buffer body must be counted another way. */
export function requestModelId(init: unknown): string | null {
  const body = (init as { body?: unknown } | null | undefined)?.body;
  if (typeof body !== 'string' || !body.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(body) as { model?: unknown };
    return typeof parsed?.model === 'string' && parsed.model ? parsed.model : null;
  } catch {
    return null;
  }
}

/** /models status → EngineModelState. Unknown → 'unloaded' (never claim resident when unsure). */
function mapModelState(statusValue: unknown): EngineModelState {
  switch (statusValue) {
    case 'loaded': return 'loaded';
    case 'loading': return 'loading';
    case 'sleeping': return 'sleeping';
    default: return 'unloaded';
  }
}
