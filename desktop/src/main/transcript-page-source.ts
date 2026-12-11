// DEFAULT imports, deliberately. A namespace import (`import * as os`) reads
// through a live binding that a test's own `vi.spyOn(os, 'homedir')` does not
// reach — measured both ways, either specifier, 2026-09-07. The suite-wide HOME
// sandbox still applies, so this is not a "reads production" hazard; what it
// costs is that a test pointing homedir at its OWN fixture directory is
// silently ignored, and the module reads the shared sandbox instead — a test
// that passes or fails for a reason unrelated to what it meant to check.
// Pinned by tests/home-sandbox-import-style.test.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SAFE_ID_RE } from './session-browser';
import { ccProjectSlug } from './slug-encoding';

/**
 * Where a session's transcript lives, for paged history, when the transcript
 * WATCHER cannot say.
 *
 * WHY this exists. `TranscriptWatcher.pageSourceFor` only answers for a session
 * it is actively tailing, and there are three ordinary moments when it is not:
 *
 *  1. Between resuming a Claude Code session and CC's SessionStart hook
 *     reporting its transcript path (a second or two).
 *  2. After the session's process exits — session-exit tears the watcher down,
 *     but the conversation stays on screen and is still scrollable.
 *  3. In the buddy floater, which asks for a page of a session it never watched.
 *
 * Only the FIRST page request carries a fallback locator (the resume handler
 * has the ids; the scroll-up sentinel and the floater have only a cursor), so
 * before this the answer to every later request in those windows was
 * `{events: [], cursor: null, hasMore: false}` — byte-for-byte the answer for
 * "you have reached the beginning of the conversation". The reducer believed it,
 * dropped the cursor and stopped rendering the scroll-up sentinel, and the rest
 * of the conversation became permanently unreachable in that window.
 * (Destin, 2026-09-07: "the first handful of messages load fine, but then
 * nothing before those loads.")
 *
 * So: remember the file, from whichever source spoke first, and answer from
 * memory whenever the watcher cannot.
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

/** Reconcile native history only when the session is idle. Older pages may
 * also contain newly inserted specialist events, so a cursor alone cannot prove
 * their unfinished tools have stopped. (The "not inherited" half of this rule went with the
 * inherited-by-transfer mark, one-core R5-2: a screen that opens a session now always
 * reads to the end of the file and is told by the replay-complete marker as well.) */
export function shouldReconcileNativePage(opts: {
  nativeIdle: boolean; olderPage: boolean;
}): boolean {
  return opts.nativeIdle;
}

/** Capture the file boundary BEFORE spawning `claude --resume`. A later page
 * may read to EOF (before its hook installs the watcher), but must never label
 * newly appended tool calls as interrupted history. A mismatched slug/path
 * cannot prove identity, so the page handler falls back to its normal source. */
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
  for (const slug of slugs) {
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

  /**
   * Remember the authoritative path — the one CC's hook reported, already
   * resolved by the watcher. Overwrites a guess made from a locator, which
   * matters through a symlink: CC slugs its own post-realpath cwd, so a path
   * derived from ours can name a different directory.
   */
  remember(sessionId: string, source: RememberedPageSource): void {
    this.bySession.set(sessionId, source);
  }

  /**
   * Remember the file a renderer-supplied locator names. Returns false — and
   * remembers nothing — when either id is not a plain id: both shape a
   * filesystem path, so a traversal-shaped one must never reach `path.join`.
   */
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

  /**
   * The remembered source, or null. Existence is checked HERE rather than at
   * remember time: a file that has been deleted (or was never written) must
   * read as "could not locate it", never as an empty conversation.
   */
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
