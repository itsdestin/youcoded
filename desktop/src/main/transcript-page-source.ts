// DEFAULT imports: a test's `vi.spyOn(os, 'homedir')` does not reach a namespace import.
// Pinned by tests/home-sandbox-import-style.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SAFE_ID_RE } from './session-browser';
import { ccProjectSlug } from './slug-encoding';

/**
 * A remembered transcript path for paged history when TranscriptWatcher is not tailing the session (just resumed,
 * exited, or the buddy floater). An empty page would read as "beginning of conversation" and make the rest
 * unreachable.
 */
export interface RememberedPageSource {
  jsonlPath: string;
  subagentsDir: string;
}

/** Shaped like `TranscriptWatcher.pageSourceFor`'s return, so callers can use
 *  either interchangeably. `startOffset` is always 0: nothing is tailing a
 *  remembered file, so its first page must read all the way to EOF. */
export interface ResolvedPageSource extends RememberedPageSource {
  startOffset: number;
}

/** Reconcile native history only when idle: older pages may hold newly inserted specialist events,
 * so a cursor cannot prove their tools stopped. */
export function shouldReconcileNativePage(opts: {
  nativeIdle: boolean; olderPage: boolean;
}): boolean {
  return opts.nativeIdle;
}

/** Capture the file size BEFORE spawning `claude --resume`, so newly appended tool calls are never
 * labelled interrupted history. */
export function snapshotResumeBoundary(cwd: string, claudeSessionId: string): { jsonlPath: string; offset: number } | null {
  if (!SAFE_ID_RE.test(claudeSessionId)) return null;
  const jsonlPath = path.join(os.homedir(), '.claude', 'projects', ccProjectSlug(cwd), `${claudeSessionId}.jsonl`);
  try {
    const offset = fs.statSync(jsonlPath).size;
    return offset > 0 ? { jsonlPath, offset } : null;
  } catch { return null; }
}

export class TranscriptPageSources {
  private readonly bySession = new Map<string, RememberedPageSource>();

  /** The authoritative path from CC's hook. Overwrites a locator guess, which can be wrong
   *  through a symlink (CC slugs the realpath). */
  remember(sessionId: string, source: RememberedPageSource): void {
    this.bySession.set(sessionId, source);
  }

  /** Security: both ids come from the renderer and shape a path, so each must be a plain id. */
  rememberLocator(sessionId: string, claudeSessionId: unknown, projectSlug: unknown): boolean {
    if (typeof claudeSessionId !== 'string' || typeof projectSlug !== 'string') return false;
    if (!SAFE_ID_RE.test(claudeSessionId) || !SAFE_ID_RE.test(projectSlug)) return false;
    const dir = path.join(os.homedir(), '.claude', 'projects', projectSlug);
    this.remember(sessionId, {
      jsonlPath: path.join(dir, `${claudeSessionId}.jsonl`),
      subagentsDir: path.join(dir, claudeSessionId, 'subagents'),
    });
    return true;
  }

  /** Existence is checked at read time: a missing file is "not found", not an empty conversation. */
  get(sessionId: string): ResolvedPageSource | null {
    const source = this.bySession.get(sessionId);
    if (!source) return null;
    if (!fs.existsSync(source.jsonlPath)) return null;
    return { ...source, startOffset: 0 };
  }

  forget(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
