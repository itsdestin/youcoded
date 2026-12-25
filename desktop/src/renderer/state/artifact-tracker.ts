import { INBOX_PAGE_ID } from '../../shared/pages-types';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import type { ArtifactAction } from './artifact-actions';

export interface ArtifactState {
  sessionArtifacts: Record<string, ArtifactRecord[]>; // by sessionId
  sessionCwd: Record<string, string>;                 // sessionId → working dir
  projectArtifacts: Record<string, ArtifactRecord[]>; // by projectRoot
  // A pill click that couldn't resolve; shown instead of "no files yet".
  pillError: Record<string, string | null>;
  // Name of a tapped file still being looked up ("Opening <name>…"). Every way a lookup
  // ends must clear it.
  pillPending: Record<string, string | null>;
  // Per session, remembered across switches; no entry = closed.
  drawerOpenBySession: Record<string, boolean>;
  drawerExpanded: boolean;
  projectViewOpen: boolean;
  // A pinned page opens with the library closed; a card leaves it open underneath so Back
  // returns there.
  pagesViewOpen: boolean;
  /** Band, panel and frame; a null openPageId shows "No page selected". */
  pageViewOpen: boolean;
  openPageId: string | null;
  /** The page last looked at this run of the app: opening Pages again goes back to it. */
  lastPageId: string | null;
  /** The open page fills the view with the panel hidden (pinned buttons). */
  pageFocus: boolean;
  /** Bumped by PAGE_OPENED with `chat` (Edit in chat): the page host opens the page's assistant when it changes. */
  pageChatAsk: number;
  // ProjectView uses the key 'project-view'.
  activeArtifactBySession: Record<string, string | null>;
  /** Goes up each time something is opened in that chat's panel, the file already open included. */
  openedCountBySession?: Record<string, number>;
  /** Records added to the list here that no refresh has listed yet; only these survive a
   *  refresh that lacks them. */
  localArtifactIdsBySession?: Record<string, string[]>;
  gitReviewBySession: Record<string, boolean>;
  // A previewed conversation takes the pane instead of an artifact: setting either clears
  // the other.
  activeSessionPreviewBySession: Record<string, { provider: 'claude' | 'native'; id: string; title: string } | null>;
  // Previewed conversations, newest first. Not persisted.
  referencedSessionsBySession: Record<string, Array<{ provider: 'claude' | 'native'; id: string; title: string; lastActive: string }>>;
}

export const initialArtifactState: ArtifactState = {
  sessionArtifacts: {},
  sessionCwd: {},
  projectArtifacts: {},
  pillError: {},
  pillPending: {},
  drawerOpenBySession: {},
  drawerExpanded: false,
  projectViewOpen: false,
  pagesViewOpen: false,
  pageViewOpen: false,
  openPageId: null,
  lastPageId: null,
  pageFocus: false,
  pageChatAsk: 0,
  activeArtifactBySession: {},
  gitReviewBySession: {},
  activeSessionPreviewBySession: {},
  referencedSessionsBySession: {},
};

const opened = (s: ArtifactState, id: string) => ({ ...s.openedCountBySession, [id]: (s.openedCountBySession?.[id] ?? 0) + 1 });

export function artifactReducer(s: ArtifactState, a: ArtifactAction): ArtifactState {
  switch (a.type) {
    case 'SESSION_ARTIFACTS_LOADED': {
      // Not a plain replacement: the open file is held by id, and a wholesale refresh can
      // legitimately lack
      //   - an on-disk record opened from a chat path (`discovered`, keyed by path) that
      //     got a permanent id on first write: follow it to the internal record there;
      //   - a record added here that a refresh started before it existed.
      // Match by path only for discovered records: an outside file's `path` is just its
      // name, so two same-named files must never swap.
      const sid = a.sessionId;
      const local = s.localArtifactIdsBySession?.[sid] ?? [];
      const listed = new Set(a.artifacts.map((x) => x.id));
      const plain = {
        ...s,
        sessionArtifacts: { ...s.sessionArtifacts, [sid]: a.artifacts },
        localArtifactIdsBySession: { ...s.localArtifactIdsBySession, [sid]: [] as string[] },
      };
      const activeId = s.activeArtifactBySession[sid];
      const prev = activeId ? (s.sessionArtifacts[sid] ?? []).find((x) => x.id === activeId) : undefined;
      if (!prev || listed.has(prev.id)) return plain;
      const moved = (prev as { discovered?: boolean }).discovered
        ? a.artifacts.find((x) => x.kind === 'internal' && x.path === prev.path)
        : undefined;
      if (moved) return { ...plain, activeArtifactBySession: { ...s.activeArtifactBySession, [sid]: moved.id } };
      if (!local.includes(prev.id)) return plain;
      return {
        ...plain,
        sessionArtifacts: { ...s.sessionArtifacts, [sid]: [...a.artifacts, prev] },
        localArtifactIdsBySession: { ...s.localArtifactIdsBySession, [sid]: [prev.id] },
      };
    }
    case 'SESSION_ARTIFACT_UPSERTED': {
      const existing = (s.sessionArtifacts[a.sessionId] ?? []).filter((x) => x.id !== a.replaces);
      const followed = a.replaces !== undefined && s.activeArtifactBySession[a.sessionId] === a.replaces
        ? { activeArtifactBySession: { ...s.activeArtifactBySession, [a.sessionId]: a.artifact.id } } : {};
      const i = existing.findIndex((x) => x.id === a.artifact.id);
      const next = i >= 0
        ? existing.map((x, j) => (j === i ? a.artifact : x))
        : [...existing, a.artifact];
      const local = (s.localArtifactIdsBySession?.[a.sessionId] ?? []).filter((id) => id !== a.replaces);
      return {
        ...s,
        ...followed,
        sessionArtifacts: { ...s.sessionArtifacts, [a.sessionId]: next },
        ...(i < 0 ? { localArtifactIdsBySession: { ...s.localArtifactIdsBySession, [a.sessionId]: [...local, a.artifact.id] } } : {}),
      };
    }
    case 'SET_SESSION_CWD':
      return { ...s, sessionCwd: { ...s.sessionCwd, [a.sessionId]: a.cwd } };
    case 'PILL_RESOLVE_STARTED':
      return { ...s, pillPending: { ...s.pillPending, [a.sessionId]: a.name } };
    case 'PILL_RESOLVE_FAILED':
      return {
        ...s,
        pillError: { ...s.pillError, [a.sessionId]: a.message },
        pillPending: { ...s.pillPending, [a.sessionId]: null },
      };
    case 'PILL_ERROR_CLEARED':
      return {
        ...s,
        pillError: { ...s.pillError, [a.sessionId]: null },
        pillPending: { ...s.pillPending, [a.sessionId]: null },
      };
    case 'DRAWER_OPENED':
      return { ...s, drawerOpenBySession: { ...s.drawerOpenBySession, [a.sessionId]: true } };
    case 'DRAWER_CLOSED':
      return {
        ...s,
        drawerOpenBySession: { ...s.drawerOpenBySession, [a.sessionId]: false },
        drawerExpanded: false,
        activeArtifactBySession: { ...s.activeArtifactBySession, [a.sessionId]: null },
        pillError: { ...s.pillError, [a.sessionId]: null },
        pillPending: { ...s.pillPending, [a.sessionId]: null },
        gitReviewBySession: { ...s.gitReviewBySession, [a.sessionId]: false },
        // Closing also drops a live preview.
        activeSessionPreviewBySession: { ...s.activeSessionPreviewBySession, [a.sessionId]: null },
      };
    case 'DRAWER_EXPAND_TOGGLED':
      return { ...s, drawerExpanded: !s.drawerExpanded };
    case 'ACTIVE_ARTIFACT_SET':
      return {
        ...s,
        openedCountBySession: opened(s, a.sessionId),
        activeArtifactBySession: { ...s.activeArtifactBySession, [a.sessionId]: a.artifactId },
        pillError: { ...s.pillError, [a.sessionId]: null },
        pillPending: { ...s.pillPending, [a.sessionId]: null },
        // The review view belongs to the file it was opened from.
        gitReviewBySession: { ...s.gitReviewBySession, [a.sessionId]: false },
        activeSessionPreviewBySession: { ...s.activeSessionPreviewBySession, [a.sessionId]: null },
      };
    case 'ACTIVE_ARTIFACT_CLEARED':
      return { ...s, activeArtifactBySession: { ...s.activeArtifactBySession, [a.sessionId]: null } };
    case 'PROJECT_VIEW_OPENED':
      return { ...s, projectViewOpen: true, pageViewOpen: false, pagesViewOpen: false, openPageId: null, pageFocus: false };
    case 'PROJECT_VIEW_CLOSED':
      return { ...s, projectViewOpen: false };
    // From a focused page, the Pages button brings the panel back with the page open.
    case 'PAGE_VIEW_OPENED':
      return { ...s, pageViewOpen: true, projectViewOpen: false, pageFocus: false, openPageId: s.openPageId ?? s.lastPageId };
    case 'PAGE_VIEW_CLOSED':
      return { ...s, pageViewOpen: false, pagesViewOpen: false, openPageId: null, pageFocus: false };
    case 'PAGES_VIEW_OPENED':
      return { ...s, pagesViewOpen: true };
    case 'PAGES_VIEW_CLOSED':
      return { ...s, pagesViewOpen: false };
    case 'PAGE_OPENED':
      // The Inbox opens without the list of pages, however it was reached; the Pages button still brings the list.
      return { ...s, openPageId: a.pageId, lastPageId: a.pageId, pageViewOpen: true, pagesViewOpen: false, projectViewOpen: false, pageFocus: !!a.focus || a.pageId === INBOX_PAGE_ID,
        pageChatAsk: a.chat ? s.pageChatAsk + 1 : s.pageChatAsk };
    // The open page was deleted. Focus goes too: a focused view hides the panel, the only
    // way on.
    case 'PAGE_CLOSED':
      return { ...s, openPageId: null, lastPageId: s.lastPageId === s.openPageId ? null : s.lastPageId, pageFocus: false };
    case 'GIT_REVIEW_OPENED':
      return { ...s, gitReviewBySession: { ...s.gitReviewBySession, [a.sessionId]: true } };
    case 'GIT_REVIEW_CLOSED':
      return { ...s, gitReviewBySession: { ...s.gitReviewBySession, [a.sessionId]: false } };
    // Opens the drawer too: Preview can be clicked before the drawer exists.
    case 'SESSION_PREVIEW_SET':
      return {
        ...s,
        openedCountBySession: opened(s, a.sessionId),
        drawerOpenBySession: { ...s.drawerOpenBySession, [a.sessionId]: true },
        activeArtifactBySession: { ...s.activeArtifactBySession, [a.sessionId]: null },
        activeSessionPreviewBySession: { ...s.activeSessionPreviewBySession, [a.sessionId]: { provider: a.provider, id: a.id, title: a.title } },
        gitReviewBySession: { ...s.gitReviewBySession, [a.sessionId]: false },
      };
    case 'SESSION_PREVIEW_CLEARED':
      return { ...s, activeSessionPreviewBySession: { ...s.activeSessionPreviewBySession, [a.sessionId]: null } };
    case 'SESSION_REFERENCED': {
      const prev = s.referencedSessionsBySession[a.sessionId] ?? [];
      const rest = prev.filter((r) => !(r.provider === a.ref.provider && r.id === a.ref.id));
      return { ...s, referencedSessionsBySession: { ...s.referencedSessionsBySession, [a.sessionId]: [a.ref, ...rest] } };
    }
    // Without this, closed tabs' file lists stay in memory until restart. Safe even though
    // a resumed native conversation reuses its id (its view re-lists from disk). Only KEYS
    // go: other sessions' referenced/preview entries name past conversations, not tabs.
    // projectArtifacts is keyed by folder and stays.
    case 'SESSION_REMOVED': {
      const id = a.sessionId;
      let changed = false;
      const without = <T>(rec: Record<string, T>): Record<string, T> => {
        if (!(id in rec)) return rec;
        changed = true;
        const { [id]: _removed, ...rest } = rec;
        return rest;
      };
      const next: ArtifactState = {
        ...s,
        sessionArtifacts: without(s.sessionArtifacts),
        sessionCwd: without(s.sessionCwd),
        pillError: without(s.pillError),
        pillPending: without(s.pillPending),
        drawerOpenBySession: without(s.drawerOpenBySession),
        activeArtifactBySession: without(s.activeArtifactBySession),
        gitReviewBySession: without(s.gitReviewBySession),
        activeSessionPreviewBySession: without(s.activeSessionPreviewBySession),
        referencedSessionsBySession: without(s.referencedSessionsBySession),
        ...(s.openedCountBySession ? { openedCountBySession: without(s.openedCountBySession) } : {}),
      };
      return changed ? next : s;
    }
    default:
      return s;
  }
}
