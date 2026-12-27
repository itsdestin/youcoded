// History, one page at a time: a screen asks for the newest page and then older ones as the reader scrolls up.
// One body for windows and phones: a page depends on the session, not on who asks.
import path from 'path';
import type { TranscriptPageRequest, TranscriptPageResult } from '../shared/types';
import type { SessionManager } from './session-manager';
import type { TranscriptWatcher } from './transcript-watcher';
import type { NativeRuntime } from './create-runtime';
import { SAFE_ID_RE } from './session-browser';
import { readTranscriptPage } from './transcript-page';
import { withMoveMarks } from './move-marks-page';
import type { MoveMark } from './mesh/move-mark';
import { findTranscriptSlug } from './ipc/session';
import { shouldReconcileNativePage, TranscriptPageSources, type ResolvedPageSource } from './transcript-page-source';

export interface TranscriptPagerDeps {
  nativeHost: NativeRuntime['nativeHost'];
  agy: NativeRuntime['agy'];
  transcriptWatcher: TranscriptWatcher;
  sessionManager: SessionManager;
  /** Where this session's chat moved between computers (main/mesh/move-mark.ts). */
  moveMarks?: (sessionId: string) => Promise<MoveMark[]>;
}

export function createTranscriptPager({ nativeHost, agy, transcriptWatcher, sessionManager, moveMarks }: TranscriptPagerDeps) {
  const pageSources = new TranscriptPageSources(); // where each session's file is, also after its process ended
  // Where a resumed Claude Code file ended before the resume spawned.
  const resumePageBoundaries = new Map<string, { jsonlPath: string; offset: number }>();

  const page = async (req: TranscriptPageRequest): Promise<TranscriptPageResult> => {
    const empty: TranscriptPageResult = { events: [], cursor: null, hasMore: false };
    if (!req || typeof req.sessionId !== 'string') return empty;
    const { sessionId, beforeCursor } = req;
    // A screen that opened or was rebuilt missed the live stream, so its first page reads to the end of the file.
    const readToEnd = !beforeCursor && req.toEnd === true;

    // Built-in assistant: null for any other runtime's id.
    const idleBeforeRead = nativeHost.isLive(sessionId) && nativeHost.isIdle(sessionId);
    let nativePage: Awaited<ReturnType<typeof nativeHost.getHistoryPageAsync>>;
    // A file that exists but cannot be read says `unresolved` (retry), never an empty beginning.
    try { nativePage = await nativeHost.getHistoryPageAsync(sessionId, beforeCursor ? beforeCursor.offset : null, beforeCursor?.path?.startsWith('native-bytes:')); }
    catch { return { ...empty, unresolved: true }; }
    if (nativePage !== null) {
      return {
        events: nativePage.events,
        // `offset` is a byte position or an array index (the path says which); the screen treats the cursor as opaque.
        cursor: nativePage.hasMore ? { path: `${nativePage.byBytes ? 'native-bytes' : 'native'}:${sessionId}`, offset: nativePage.nextIndex!, sizeAtRead: 0 } : null,
        hasMore: nativePage.hasMore,
        reconcileInterrupted: shouldReconcileNativePage({ nativeIdle: idleBeforeRead && nativeHost.isIdle(sessionId), olderPage: !!beforeCursor }),
      };
    }

    // Antigravity pages over its own file. The id is checked before it can shape a path.
    const agyFile = SAFE_ID_RE.test(sessionId) ? await agy.transcriptPathFor(sessionId) : null;
    if (agyFile) {
      const page = await readTranscriptPage({ jsonlPath: agyFile, sessionId, endOffset: beforeCursor ? beforeCursor.offset : null, format: 'native' });
      // Idle-gated: the screen closes unfinished tool cards, and a tool running right now is real.
      return { ...page, reconcileInterrupted: shouldReconcileNativePage({ nativeIdle: !agy.isRunning(sessionId), olderPage: !!beforeCursor }) };
    }

    let source: ResolvedPageSource | null = transcriptWatcher.pageSourceFor(sessionId);
    // View only: no watcher, no resume of ours in flight, and no live process, so background work that never
    // reported an end can be settled. All three, because settling running work as stopped is permanent.
    const ours = sessionManager.getSession(sessionId);
    const liveProcess = !!ours && ours.provider === 'claude' && ours.status !== 'destroyed';
    const viewOnly = !source && !resumePageBoundaries.has(sessionId) && !liveProcess;
    if (!source) {
      // No watcher yet, any more, or ever (buddy): use the locator ids from this or the first request.
      pageSources.rememberLocator(sessionId, req.claudeSessionId, req.projectSlug);
      source = pageSources.get(sessionId);
      // The id may itself be the conversation's transcript id.
      if (!source && SAFE_ID_RE.test(sessionId)) {
        const found = await findTranscriptSlug(sessionId, req.projectSlug);
        if (found.slug) {
          const jsonlPath = path.join(found.projectsDir, found.slug, sessionId + '.jsonl');
          source = { jsonlPath, subagentsDir: path.join(path.dirname(jsonlPath), sessionId, 'subagents'), startOffset: 0 };
        }
      }
      // Not `empty`: that reads as "beginning of the conversation" and drops scroll-up for good.
      if (!source) return { ...empty, unresolved: true };
    }
    // The first page stops at the watcher's cutoff (the screen de-duplicates any overlap).
    const saved = resumePageBoundaries.get(sessionId);
    const resumeOffset = saved?.jsonlPath === source.jsonlPath ? saved.offset : null;
    const endOffset = beforeCursor ? beforeCursor.offset : (readToEnd ? null : (source.startOffset || null));
    const page = await readTranscriptPage({
      jsonlPath: source.jsonlPath, sessionId, endOffset, subagentsDir: source.subagentsDir,
    });
    // Only tools that began before the resume spawned are marked interrupted; the watcher cutoff can be too late.
    const entirelyOld = resumeOffset != null && !!beforeCursor && beforeCursor.offset <= resumeOffset;
    const reconcile = resumeOffset != null && !entirelyOld;
    const old = reconcile ? await readTranscriptPage({ jsonlPath: source.jsonlPath,
      sessionId, endOffset: resumeOffset }) : null;
    return { ...page, ...(viewOnly ? { reconcileBackground: true } : {}), reconcileInterrupted: entirelyOld, reconcileInterruptedToolIds: old
      ? [...new Set(old.events.filter(ev => ev.type === 'tool-use').map(ev => ev.data.toolUseId).filter((id): id is string => !!id))]
      : undefined };
  };

  return {
    page: async (req: TranscriptPageRequest): Promise<TranscriptPageResult> => {
      const got = await page(req);
      if (!moveMarks || !got.events.length) return got;
      // a mark that cannot be made never costs the history
      const marks = await moveMarks(req.sessionId).catch(() => []); // benign: the page is shown without it
      return marks.length ? { ...got, events: withMoveMarks(got.events, marks, req.sessionId) } : got;
    },
    /** The watcher's own path for a session, so scroll-back works after the process exits. */
    remember: (sessionId: string, source: ResolvedPageSource): void => { pageSources.remember(sessionId, source); },
    /** A resume knows its file before any screen has said where the history is (a chat started by a move from another device). */
    rememberResumed: (sessionId: string, jsonlPath: string): void => { pageSources.rememberResumed(sessionId, jsonlPath); },
    /** The file this session's history is known to be in, if any. */
    jsonlPathOf: (sessionId: string): string | undefined => pageSources.get(sessionId)?.jsonlPath,
    noteResumeBoundary: (sessionId: string, boundary: { jsonlPath: string; offset: number }): void => { resumePageBoundaries.set(sessionId, boundary); },
    forget(sessionId: string): void {
      pageSources.forget(sessionId);
      resumePageBoundaries.delete(sessionId);
    },
  };
}
