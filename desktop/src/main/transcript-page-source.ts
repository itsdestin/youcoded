// DEFAULT imports: a test's `vi.spyOn(os, 'homedir')` does not reach a namespace import.
// Pinned by tests/home-sandbox-import-style.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SAFE_ID_RE } from './session-browser';
import { ccProjectSlug, isAutomationSlug } from './slug-encoding';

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

/**
 * The resume boundary for a conversation wherever its file lives (the project-copy switch, U1). `snapshotResumeBoundary` only looks under the slug of the folder the chat is started in; a chat whose project was COPIED to this
 * device is started in this device's own folder, but its transcript stays under the slug of the folder the chat was written in on the other device (Claude Code `--resume` finds the conversation by id in any project folder and keeps
 * appending to that same file; docs/cc-dependencies.md "Talk-only start"). Looking only under the new folder's slug gave no boundary, so the chat view followed the new folder's empty slug: history missing, replies never shown.
 * So: the folder's own slug first; otherwise the first project folder that holds `<id>.jsonl`. Async: the projects folder can be large.
 */
export async function findResumeBoundary(cwd: string, claudeSessionId: string): Promise<{ jsonlPath: string; offset: number } | null> {
  const own = snapshotResumeBoundary(cwd, claudeSessionId);
  if (own || !SAFE_ID_RE.test(claudeSessionId)) return own;
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const slugs = await fs.promises.readdir(projectsDir).catch(() => [] as string[]);
  // An automation run's saved session is never a chat (see isAutomationSlug).
  for (const slug of slugs.filter((s) => !isAutomationSlug(s))) {
    const jsonlPath = path.join(projectsDir, slug, `${claudeSessionId}.jsonl`);
    const offset = await fs.promises.stat(jsonlPath).then((st) => st.size, () => 0);
    if (offset > 0) return { jsonlPath, offset };
  }
  return null;
}

/** Which transcript file to tail once Claude Code's SessionStart hook has reported its own path.
 * WHY: a chat resumed in a different folder than the one it was written in (the project does not exist on this device, so the session falls back to
 * the home folder) is reported by Claude Code under the HOME folder's name, yet Claude Code keeps appending to the file it found at resume (the one we
 * started the session on). Tailing the reported, never-created file showed no reply and left the thinking indicator on for ever. So: a reported file
 * that exists wins; otherwise the file the session was started on (when it exists); otherwise the reported path (a brand-new session creates it). */
export function chooseTranscriptPath(reported: string | undefined, startedOn: string | null | undefined, claudeId?: string): string | undefined {
  if (reported && fs.existsSync(reported)) return reported;
  // WHY the file name must be exactly `<claudeId>.jsonl`: only then is it the SAME conversation resumed in another folder. A resume can also start a NEW conversation id whose file is only created
  // at the first message; following the old file would then never show a reply. No id given, or a different one: keep the reported path.
  if (startedOn && claudeId && path.basename(startedOn) === `${claudeId}.jsonl` && fs.existsSync(startedOn)) return startedOn;
  return reported;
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

  /**
   * Remember the file a resumed session was started on, at the moment it is started (the file `snapshotResumeBoundary` found).
   * WHY: a session started by the MAIN process (a chat moved here from another device) has no screen asking with a locator, and Claude Code's
   * SessionStart hook can be minutes away (the folder-trust prompt waits for a person), so the first page used to answer "not found" until the
   * screen gave up and drew an empty chat ("Start a conversation") over a chat with all its history. The hook's own path still overwrites this.
   */
  rememberResumed(sessionId: string, jsonlPath: string): void {
    this.remember(sessionId, { jsonlPath, subagentsDir: path.join(path.dirname(jsonlPath), path.basename(jsonlPath, '.jsonl'), 'subagents') });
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
