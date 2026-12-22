// Registry verify.ts's ancestor walk checks: root pids of Bash calls this app
// spawned, which calls have been given a password (for `sudo -K`), and the sudo
// path to run it with.
'use strict';

import type { ProcReader } from './proc-info';
import { createProcReader } from './proc-info';

export interface RunningCallMeta {
  sessionId: string;
  toolCallId: string;
  specialist?: string;
}

/** startTime rides along so a recycled root pid never matches. */
export interface RunningCallEntry extends RunningCallMeta {
  rootPid: number;
  startTime: number;
}

/**
 * Root pid (the setsid leader, foreground or background) -> call. Granted calls
 * are a Set, not a count: one call can authenticate more than once.
 */
export class RunningCalls {
  private readonly byRootPid = new Map<number, RunningCallEntry>();
  private readonly grantedToolCallIds = new Set<string>();
  private readonly reader: ProcReader;
  /** The `-K` target: the path verify.ts validated, never a PATH lookup. */
  private verifiedSudoPathValue: string | undefined;

  constructor(reader: ProcReader = createProcReader()) {
    this.reader = reader;
  }

  /** Reads the start time itself; a pid that already exited is not registered. */
  async registerPid(rootPid: number, meta: RunningCallMeta): Promise<void> {
    const startTime = await this.reader.startTime(rootPid);
    if (startTime === null) return;
    this.register(rootPid, startTime, meta);
  }

  /** Recorded on every delivery. */
  recordSudoPath(sudoExePath: string): void {
    this.verifiedSudoPathValue = sudoExePath;
  }

  get verifiedSudoPath(): string | undefined {
    return this.verifiedSudoPathValue;
  }

  /** Foreground AND background, so a handed-off call still resolves. */
  register(rootPid: number, startTime: number, meta: RunningCallMeta): void {
    this.byRootPid.set(rootPid, { rootPid, startTime, ...meta });
  }

  /** Idempotent. */
  unregister(rootPid: number): void {
    this.byRootPid.delete(rootPid);
  }

  /** Undefined for anything not currently a registered root. */
  lookup(rootPid: number): RunningCallEntry | undefined {
    return this.byRootPid.get(rootPid);
  }

  /** Idempotent per call. */
  markGranted(toolCallId: string): void {
    this.grantedToolCallIds.add(toolCallId);
  }

  /** True only when this empties the granted set: the caller then runs `sudo -K`. */
  release(toolCallId: string): boolean {
    if (!this.grantedToolCallIds.has(toolCallId)) return false;
    this.grantedToolCallIds.delete(toolCallId);
    return this.grantedToolCallIds.size === 0;
  }

  /** Test/diagnostic helper. */
  grantedCount(): number {
    return this.grantedToolCallIds.size;
  }
}
