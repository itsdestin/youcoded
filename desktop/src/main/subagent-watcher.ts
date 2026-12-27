import fs from 'fs';
import path from 'path';
import { parseTranscriptLine } from './transcript-watcher';
import { SubagentIndex, SubagentMeta } from './subagent-index';
import { TranscriptEvent, StampableEvent, stampSubagent } from '../shared/types';

/** `agent-<id>.jsonl` — a helper's transcript (not its .meta.json). */
function isAgentJsonl(name: string): boolean {
  return name.endsWith('.jsonl') && name.startsWith('agent-');
}
function agentIdOf(name: string): string {
  return name.slice('agent-'.length, -'.jsonl'.length);
}

/** Most bytes one helper-transcript read takes at once. */
const SUBAGENT_READ_CAP_BYTES = 1024 * 1024;

/** How much newer than start() a file must look to count as new. The app and disk clocks can differ by a Windows
 *  tick; erring old is safe, since the page reader still shows the helper. */
const NEW_FILE_MARGIN_MS = 50;

interface PerFileState {
  agentId: string;
  jsonlPath: string;
  metaPath: string;
  offset: number;
  // Incomplete last line, kept as BYTES: a string carry corrupts split UTF-8 characters.
  partialBytes: Buffer;
  // One read per file at a time; overlapping triggers coalesce into a rerun.
  reading: boolean;
  rerunQueued: boolean;
  seenUuids: Set<string>;
  watcher: fs.FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  // Parent's tool-result landed: the watch is released. The entry stays, or a rescan would replay the file.
  settled: boolean;
  meta: SubagentMeta;
}

export interface SubagentWatcherOptions {
  sessionId: string;
  subagentsDir: string;
  index: SubagentIndex;
  emit: (event: TranscriptEvent) => void;
  /** Tests only: also read transcripts that exist at start(). */
  replayExisting?: boolean;
}

/**
 * Watches one session's `subagents/` folder and streams each helper's JSONL, stamped with its parent Agent call.
 * Safety-net polls run only on Windows (flaky fs.watch) or when a watch fails. No timer is armed until needed.
 */
export class SubagentWatcher {
  private readonly sessionId: string;
  private readonly subagentsDir: string;
  private readonly index: SubagentIndex;
  private readonly emitFn: (event: TranscriptEvent) => void;
  private perFile = new Map<string, PerFileState>();
  private dirWatcher: fs.FSWatcher | null = null;
  private dirPollTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  // macOS start-gap rescans.
  private gapRescanTimers: ReturnType<typeof setTimeout>[] = [];
  private started = false;
  // `generation` bumps on stop(), so an in-flight scan tracks nothing.
  private scanInFlight: Promise<void> | null = null;
  private rescanQueued = false;
  private generation = 0;
  // Set by start(); consumed by the first directory scan only.
  private startAtEndOnce = false;
  private readonly replayExisting: boolean;
  private startedAtMs = 0;

  constructor(opts: SubagentWatcherOptions) {
    this.sessionId = opts.sessionId;
    this.subagentsDir = opts.subagentsDir;
    this.index = opts.index;
    this.emitFn = opts.emit;
    this.replayExisting = opts.replayExisting ?? false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // Existing helper files start at their END: replaying them all froze the app and used hundreds of MB. History
    // comes through getHistory; later files are read from byte 0.
    this.startedAtMs = Date.now();
    this.startAtEndOnce = !this.replayExisting;
    void this.scanDirectory();
    this.attachDirWatcher();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.generation++;
    this.scanInFlight = null;
    this.rescanQueued = false;
    if (this.dirWatcher) { this.dirWatcher.close(); this.dirWatcher = null; }
    if (this.dirPollTimer) { clearInterval(this.dirPollTimer); this.dirPollTimer = null; }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
    for (const t of this.gapRescanTimers) clearTimeout(t);
    this.gapRescanTimers = [];
    // Null first, so a late callback finds state cleaned up.
    for (const state of this.perFile.values()) {
      if (state.watcher) { state.watcher.close(); state.watcher = null; }
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    }
    this.perFile.clear();
  }

  /**
   * Helper replay for one history page. `index` is a throwaway primed with the page's Agent calls, never the live
   * one. Reads run in parallel, but BINDING and output stay in directory order (same descriptions bind in order).
   */
  async getHistory(index: SubagentIndex, only?: ReadonlySet<string>): Promise<TranscriptEvent[]> {
    let names: string[];
    try { names = await fs.promises.readdir(this.subagentsDir); } catch { return []; }
    const agentIds = names.filter(isAgentJsonl).map(agentIdOf);
    const metas = await Promise.all(agentIds.map((id) => this.readMeta(id)));
    const bound: { agentId: string; parentToolUseId: string }[] = [];
    agentIds.forEach((agentId, i) => {
      const meta = metas[i];
      if (!meta) return;
      const parentToolUseId = index.bindSubagent(agentId, meta);
      if (parentToolUseId) bound.push({ agentId, parentToolUseId });
    });
    // Only helpers whose parent is on this page are read at all.
    const raws = await Promise.all(bound.map(({ agentId }) =>
      only && !only.has(agentId) ? null : fs.promises.readFile(path.join(this.subagentsDir, `agent-${agentId}.jsonl`), 'utf8').catch(() => null)));
    const events: TranscriptEvent[] = [];
    bound.forEach(({ agentId, parentToolUseId }, i) => {
      const raw = raws[i];
      if (raw == null) return;
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // 'recorded': history keeps its own times.
        const parsed = parseTranscriptLine(trimmed, this.sessionId, undefined, 'recorded');
        for (const ev of parsed) {
          events.push(this.stamp(ev, parentToolUseId, agentId));
        }
      }
    });
    return events;
  }

  /** Emits buffered events once the parent Agent call is known. */
  flushPendingFor(agentId: string): void {
    const res = this.index.tryFlushPending(agentId);
    if (!res) return;
    // Safe cast: only deliver() buffers, and only StampableEvents.
    for (const ev of res.events as StampableEvent[]) {
      this.emitFn(this.stamp(ev, res.parentToolUseId, agentId));
    }
  }

  flushAllPending(): void {
    for (const agentId of this.perFile.keys()) this.flushPendingFor(agentId);
  }

  /** Test-only hook: force a re-read of a single subagent file. */
  forceRereadFor(agentId: string): void {
    const state = this.perFile.get(agentId);
    if (state) this.readNewLines(state).catch(() => undefined);
  }

  /** A helper just started: look now, so the polls can stay slow. */
  kickScan(): void {
    if (!this.started) return;
    if (!fs.existsSync(this.subagentsDir)) {
      // Not created yet. Off Windows this is the only place the bootstrap poll is armed.
      this.startBootstrapPoll();
      return;
    }
    if (!this.dirWatcher) {
      if (this.dirPollTimer) { clearInterval(this.dirPollTimer); this.dirPollTimer = null; }
      void this.scanDirectory();
      this.attachDirWatcher();
      return;
    }
    void this.scanDirectory();
  }

  /**
   * The parent's tool-result landed: a final read, then release the helper's watch and poll. A late write still
   * arrives through the directory watch (onDirEvent) or directory poll (drainSettled).
   */
  async settleByParent(parentToolUseId: string): Promise<void> {
    for (const state of this.perFile.values()) {
      if (this.index.lookup(state.agentId) !== parentToolUseId) continue;
      try { await this.readNewLines(state); } catch { /* file may be gone */ }
      state.settled = true;
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (state.watcher) { state.watcher.close(); state.watcher = null; }
    }
  }

  /** Test-only. */
  hasActivePoll(agentId: string): boolean {
    return !!this.perFile.get(agentId)?.pollTimer;
  }

  /** Test-only. */
  hasActiveWatch(agentId: string): boolean {
    return !!this.perFile.get(agentId)?.watcher;
  }

  /** Test-only. */
  trackedCount(): number {
    return this.perFile.size;
  }

  // ---- internals ----

  private async readMeta(agentId: string): Promise<SubagentMeta | null> {
    const metaPath = path.join(this.subagentsDir, `agent-${agentId}.meta.json`);
    try {
      const raw = await fs.promises.readFile(metaPath, 'utf8');
      const obj = JSON.parse(raw);
      if (typeof obj?.description !== 'string' || typeof obj?.agentType !== 'string') return null;
      // toolUseId names the exact parent card.
      return {
        description: obj.description, agentType: obj.agentType,
        ...(typeof obj.toolUseId === 'string' && obj.toolUseId ? { toolUseId: obj.toolUseId } : {}),
      };
    } catch { return null; }
  }

  /** Also drains a late write to a SETTLED helper, which has no watch of its own. */
  private onDirEvent(filename: string | Buffer | null): void {
    void this.scanDirectory();
    if (!filename) return;
    const name = filename.toString();
    if (!isAgentJsonl(name)) return;
    const state = this.perFile.get(agentIdOf(name));
    if (state?.settled) this.readNewLines(state).catch(() => undefined);
  }

  /** Tracks new helpers. Single-flight with one rerun (on Linux the watch fires per appended line), so two scans
   *  never track the same helper. Directory order matters for binding. */
  private scanDirectory(): Promise<void> {
    if (this.scanInFlight) { this.rescanQueued = true; return this.scanInFlight; }
    const gen = this.generation;
    // Only the first scan sees pre-existing files.
    const startAtEnd = this.startAtEndOnce;
    this.startAtEndOnce = false;
    let run: Promise<void> | null = null;
    let firstPass = true;
    run = (async () => {
      try {
        do {
          this.rescanQueued = false;
          await this.scanOnce(gen, startAtEnd && firstPass);
          firstPass = false;
        } while (this.rescanQueued && gen === this.generation);
      } finally {
        if (this.scanInFlight === run) this.scanInFlight = null;
      }
    })();
    this.scanInFlight = run;
    return run;
  }

  private async scanOnce(gen: number, startAtEnd = false): Promise<void> {
    let names: string[];
    try { names = await fs.promises.readdir(this.subagentsDir); } catch { return; }
    if (gen !== this.generation) return;
    const fresh = names.filter(isAgentJsonl).map(agentIdOf).filter((id) => !this.perFile.has(id));
    if (fresh.length === 0) return;
    // Sizes are taken right after the listing, as close to "now" as possible. A file created after start() is read
    // from byte 0 (NEW_FILE_MARGIN_MS).
    const sizesP = startAtEnd
      ? Promise.all(fresh.map((id) => fs.promises.stat(path.join(this.subagentsDir, `agent-${id}.jsonl`)).then(
          (st) => ((st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) >= this.startedAtMs + NEW_FILE_MARGIN_MS ? 0 : st.size), () => 0)))
      : null;
    const metas = await Promise.all(fresh.map((id) => this.readMeta(id)));
    const sizes = sizesP ? await sizesP : null;
    if (gen !== this.generation) return; // stop() ran during the reads
    fresh.forEach((agentId, i) => {
      const meta = metas[i];
      if (meta) this.trackSubagent(agentId, meta, sizes ? sizes[i] : 0);
    });
  }

  private attachDirWatcher(): void {
    if (!fs.existsSync(this.subagentsDir)) {
      // Created only once a helper runs; off Windows, kickScan() arms the poll then.
      if (process.platform === 'win32') this.startBootstrapPoll();
      return;
    }
    try {
      this.dirWatcher = fs.watch(this.subagentsDir, (_evt, filename) => this.onDirEvent(filename));
      this.dirWatcher.on('error', () => {
        if (this.dirWatcher) { this.dirWatcher.close(); this.dirWatcher = null; }
        this.startDirPoll();
      });
      // Only Windows drops notifications from an armed watch.
      if (process.platform === 'win32') this.startDirPoll();
      if (process.platform === 'darwin') this.scheduleGapRescans();
    } catch {
      this.startDirPoll();
    }
  }

  /** macOS FSEvents starts delivering a moment after the watch is created; two rescans cover that gap. */
  private scheduleGapRescans(): void {
    for (const delay of [500, 2_000]) {
      const t = setTimeout(() => {
        if (!this.started) return;
        void this.scanDirectory();
        for (const state of this.perFile.values()) this.readNewLines(state).catch(() => undefined);
      }, delay);
      t.unref?.();
      this.gapRescanTimers.push(t);
    }
  }

  /** Waits for the folder, then watches it. Slow on purpose: kickScan() is the fast path. */
  private startBootstrapPoll(): void {
    if (this.dirPollTimer) return;
    this.dirPollTimer = setInterval(() => {
      if (!this.started) return;
      if (fs.existsSync(this.subagentsDir)) {
        if (this.dirPollTimer) { clearInterval(this.dirPollTimer); this.dirPollTimer = null; }
        void this.scanDirectory();
        this.attachDirWatcher();
      }
    }, 5000);
  }

  private startDirPoll(): void {
    if (this.dirPollTimer) return;
    // A safety net, so slow.
    this.dirPollTimer = setInterval(() => {
      if (!this.started) return;
      void this.scanDirectory();
      this.drainSettled();
    }, 5000);
  }

  /** Late output from SETTLED helpers: under the directory poll nothing else reads them. */
  private drainSettled(): void {
    for (const state of this.perFile.values()) {
      if (state.settled) this.readNewLines(state).catch(() => undefined);
    }
  }

  /** Ages out buffered events; runs only while the buffer is non-empty. */
  private armPruneTimer(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setInterval(() => {
      this.index.pruneExpired();
      if (!this.index.hasPending() && this.pruneTimer) {
        clearInterval(this.pruneTimer);
        this.pruneTimer = null;
      }
    }, 5000);
  }

  private trackSubagent(agentId: string, meta: SubagentMeta, startOffset = 0): void {
    if (this.perFile.has(agentId)) return;
    const jsonlPath = path.join(this.subagentsDir, `agent-${agentId}.jsonl`);
    const metaPath = path.join(this.subagentsDir, `agent-${agentId}.meta.json`);
    const state: PerFileState = {
      agentId,
      jsonlPath,
      metaPath,
      offset: startOffset,
      partialBytes: Buffer.alloc(0),
      reading: false,
      rerunQueued: false,
      seenUuids: new Set(),
      watcher: null,
      pollTimer: null,
      settled: false,
      meta,
    };
    this.perFile.set(agentId, state);

    // With no parent yet, events are buffered until flushPendingFor().
    this.index.bindSubagent(agentId, meta);

    this.attachFileWatch(state);
    this.readNewLines(state).catch(() => undefined);
  }

  private attachFileWatch(state: PerFileState): void {
    try {
      state.watcher = fs.watch(state.jsonlPath, () => {
        this.readNewLines(state).catch(() => undefined);
      });
      state.watcher.on('error', () => {
        if (state.watcher) { state.watcher.close(); state.watcher = null; }
        // The directory watch covers a settled helper.
        if (state.settled) return;
        this.startFilePoll(state);
      });
      if (process.platform === 'win32') this.startFilePoll(state);
    } catch {
      this.startFilePoll(state);
    }
  }

  private startFilePoll(state: PerFileState): void {
    if (state.pollTimer) return;
    // Faster only when polling is the sole delivery path.
    state.pollTimer = setInterval(() => {
      if (!this.started) return;
      this.readNewLines(state).catch(() => undefined);
    }, state.watcher ? 5000 : 1500);
  }

  private async readNewLines(state: PerFileState): Promise<void> {
    if (state.reading) {
      state.rerunQueued = true;
      return;
    }
    state.reading = true;
    try {
      do {
        state.rerunQueued = false;
        await this.readNewLinesOnce(state);
      } while (state.rerunQueued);
    } finally {
      state.reading = false;
    }
  }

  private async readNewLinesOnce(state: PerFileState): Promise<void> {
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(state.jsonlPath); } catch { return; }
    const fileSize = stat.size;
    if (fileSize < state.offset) {
      state.offset = 0;
      state.partialBytes = Buffer.alloc(0);
    }
    if (fileSize <= state.offset) return;

    // Capped per read, then yield; partialBytes carries whatever the cap splits.
    const buffer = Buffer.alloc(Math.min(fileSize - state.offset, SUBAGENT_READ_CAP_BYTES));
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(state.jsonlPath, 'r'); } catch { return; }
    // Advance by bytesRead, never fileSize: a short read must not skip bytes.
    let bytesRead = 0;
    try {
      const result = await handle.read(buffer, 0, buffer.length, state.offset);
      bytesRead = result.bytesRead;
    } finally {
      await handle.close();
    }
    if (bytesRead === 0) return;
    state.offset += bytesRead;
    if (state.offset < fileSize) {
      // More is waiting: loop again after other work runs.
      state.rerunQueued = true;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // stop() may have run meanwhile.
    if (!this.started) return;

    // Join bytes BEFORE decoding, so split UTF-8 characters survive.
    const fresh = buffer.subarray(0, bytesRead);
    const combined = state.partialBytes.length
      ? Buffer.concat([state.partialBytes, fresh])
      : fresh;
    const lastNewline = combined.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      state.partialBytes = Buffer.from(combined);
      return;
    }
    state.partialBytes = Buffer.from(combined.subarray(lastNewline + 1));
    const text = combined.subarray(0, lastNewline).toString('utf8');
    const chunks = text.split('\n');

    for (const chunk of chunks) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const events = parseTranscriptLine(trimmed, this.sessionId);
      if (events.length === 0) continue;
      const lineUuid = events[0].uuid;
      if (lineUuid) {
        if (state.seenUuids.has(lineUuid)) continue;
        state.seenUuids.add(lineUuid);
        if (state.seenUuids.size > 500) {
          state.seenUuids = new Set([...state.seenUuids].slice(-500));
        }
      }
      for (const ev of events) this.deliver(state, ev);
    }
  }

  // index.lookup is the only source of truth for binding.
  private deliver(state: PerFileState, ev: StampableEvent): void {
    const parentToolUseId = this.index.lookup(state.agentId);
    if (parentToolUseId) {
      this.emitFn(this.stamp(ev, parentToolUseId, state.agentId));
      return;
    }
    this.index.bufferPendingEvent(state.agentId, state.meta, ev);
    // Flush now: the parent's Agent call may have arrived before this first read, and nothing would flush again.
    this.flushPendingFor(state.agentId);
    if (!this.index.lookup(state.agentId)) this.armPruneTimer();
  }

  private stamp(ev: StampableEvent, parentAgentToolUseId: string, agentId: string): StampableEvent {
    return stampSubagent(ev, parentAgentToolUseId, agentId);
  }
}
