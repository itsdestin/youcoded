import type { ArtifactRecord } from '../../shared/artifacts/types';

export type ArtifactAction =
  | { type: 'SESSION_ARTIFACTS_LOADED'; sessionId: string; artifacts: ArtifactRecord[] }
  // Upserts one artifact by id without clearing the rest (a chat path pill resolving a file
  // that isn't in the session's live list).
  | { type: 'SESSION_ARTIFACT_UPSERTED'; sessionId: string; artifact: ArtifactRecord;
      /** The id this record had before (a renamed file with no record file entry). */
      replaces?: string }
  // Lets path pills deep in markdown resolve a click without a cwd prop.
  | { type: 'SET_SESSION_CWD'; sessionId: string; cwd: string }
  // A pill click that couldn't open a file; the drawer shows this instead of "no files yet".
  | { type: 'PILL_RESOLVE_FAILED'; sessionId: string; message: string }
  | { type: 'PILL_ERROR_CLEARED'; sessionId: string }
  // A tapped path is being looked up: the drawer shows "Opening <name>…" instead of its
  // empty state.
  | { type: 'PILL_RESOLVE_STARTED'; sessionId: string; name: string }
  | { type: 'DRAWER_OPENED'; sessionId: string }
  | { type: 'DRAWER_CLOSED'; sessionId: string }
  // The drawer fills the content region (chat hidden); header and input stay.
  | { type: 'DRAWER_EXPAND_TOGGLED' }
  // ProjectView uses the sessionId 'project-view'.
  | { type: 'ACTIVE_ARTIFACT_SET'; sessionId: string; artifactId: string }
  | { type: 'ACTIVE_ARTIFACT_CLEARED'; sessionId: string }
  | { type: 'PROJECT_VIEW_OPENED' }
  | { type: 'PROJECT_VIEW_CLOSED' }
  // The page view (band, panel, frame) is what the Pages button opens, with or without a
  // page; the library (PAGES_VIEW_*) opens over it.
  | { type: 'PAGE_VIEW_OPENED' }
  | { type: 'PAGE_VIEW_CLOSED' }
  | { type: 'PAGES_VIEW_OPENED' }
  | { type: 'PAGES_VIEW_CLOSED' }
  // `focus`: the page fills the view with the panel hidden (pinned buttons).
  // `chat`: open the page with its assistant open (Edit in chat).
  | { type: 'PAGE_OPENED'; pageId: string; focus?: boolean; chat?: boolean }
  | { type: 'PAGE_CLOSED' }
  | { type: 'GIT_REVIEW_OPENED'; sessionId: string }
  | { type: 'GIT_REVIEW_CLOSED'; sessionId: string }
  // Previewing a past conversation in the drawer; excludes an active artifact.
  | { type: 'SESSION_PREVIEW_SET'; sessionId: string; provider: 'claude' | 'native'; id: string; title: string }
  | { type: 'SESSION_PREVIEW_CLEARED'; sessionId: string }
  | { type: 'SESSION_REFERENCED'; sessionId: string; ref: { provider: 'claude' | 'native'; id: string; title: string; lastActive: string } }
  // The session tab is gone from this window: drop every entry keyed by its id.
  | { type: 'SESSION_REMOVED'; sessionId: string };
