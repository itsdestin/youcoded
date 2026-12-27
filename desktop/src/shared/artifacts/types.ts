export const SIDECAR_SCHEMA_VERSION = 1;
export const INDEX_SCHEMA_VERSION = 1;

type ArtifactKind = 'internal' | 'external';
export type ArtifactStatus = 'active' | 'deleted';
type VersionAuthor = 'agent' | 'user';
// 'read': a document Claude opened but did not modify, so it is openable from the tool card without fake edit history
// (document types only). 'delivered': a file handed to the user via SendUserFile, so a script's output shows in Project View.
// Neither bumps lastModified.
export type VersionType = 'create' | 'edit' | 'delete' | 'read' | 'delivered';

export interface VersionEvent {
  id: string;            // ULID
  ts: string;            // ISO 8601
  sessionId: string;
  type: VersionType;
  author: VersionAuthor;
  // The transcript tool_use id that produced this version; optional. appendVersion dedupes on (sessionId, toolUseId), because
  // reopening a conversation replays its whole transcript. sessionId is the DESKTOP id: native sessions keep it on resume, but a
  // resumed Claude Code session gets a fresh one and is re-recorded once per resume.
  toolUseId?: string;
  // The change only added or answered comments inside a Word or Excel file; its text is as it was.
  comment?: boolean;
  // The CONVERSATION id when it differs from the desktop session (Claude Code's `--resume` keeps it). LIST_SESSION matches it
  // too, so a resumed conversation still lists the files touched before.
  conversationId?: string;
}

export interface ArtifactRecord {
  id: string;            // ULID (tracked) OR canonical relative path (discovered)
  path: string;          // canonical, relative if kind='internal'
  kind: ArtifactKind;
  absolutePath: string | null;  // canonical, set when kind='external'
  lastModified: string;  // cache, advisory
  status: ArtifactStatus; // cache, derived from latest version
  versions: VersionEvent[];
  comments: unknown[];    // empty in v1
  tags: string[];         // empty in v1
  // Synthesized at list time for files found on disk that Claude never tracked
  // (on-disk document discovery). NEVER persisted to the sidecar. Consumers must
  // treat discovered files as always-present (skip orphan/existence checks) and
  // resolve their content by PATH (id == canonical relative path), not by sidecar
  // lookup.
  discovered?: boolean;
}

export interface ManualInclude {
  path: string;          // canonical absolute
  addedAt: string;
  addedBy: 'user';
}

export interface ProjectSidecar {
  $schema: typeof SIDECAR_SCHEMA_VERSION;
  projectId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  artifacts: ArtifactRecord[];
  manualExcludes: string[];     // canonical paths
  manualIncludes: ManualInclude[];
}

// Enforced by both setters and the input's maxLength, so a pasted document cannot bloat a file that syncs to every device.
export const PROJECT_DESCRIPTION_MAX = 200;

export interface CentralIndexProject {
  id: string;
  name: string;
  path: string;           // canonical absolute
  lastIndexed: string;
  lastSession: string | null;
  contentTypes: ('artifacts' | 'conversations')[];
  // Files Claude directly created or edited (tracked). Cheap sidecar count; withCounts makes it the non-deleted, on-disk count.
  stats: { artifactCount: number };
  // Computed only for LIST_PROJECTS_INDEX withCounts, not persisted. fileCount = the folder's on-disk documents (unlike
  // stats.artifactCount); conversationCount = past sessions in the folder.
  fileCount?: number;
  // Discovery hit a cap: show "N+". Home and drive roots are not scanned and get no fileCount.
  fileCountTruncated?: boolean;
  conversationCount?: number;
  /** Home or a drive root: its files are never counted, so no file number is shown. */
  filesUncounted?: boolean;
  /** Chats brought in from another app, which are files here rather than conversations. */
  importedChatCount?: number;
  // A local folder's description, overlaid at list time from saved folders. A synced project's arrives on the syncSpaces
  // status instead, and the hero prefers that one.
  description?: string | null;
  // When the person last used the folder (ms); set at list time, absent when unknown. The project list is sorted by it.
  usedAt?: number;
  // The project's folder is not on disk any more; set at list time ("Folder missing").
  missing?: boolean;
}

export interface CentralIndex {
  $schema: typeof INDEX_SCHEMA_VERSION;
  projects: CentralIndexProject[];
}
