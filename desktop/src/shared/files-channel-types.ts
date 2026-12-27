// Request/response rows of the artifacts:*, project:*, git:*, chatsearch:*, pages:*, fs:read-head and file:upload channels.
// ChannelTypes extends this. Push channels are not rows: they have no request.
// Answers are derived from the handler functions so they cannot drift; those are TYPE imports only (shared/ never loads main/).
import type { FileRestoreResult, FileVersionList } from './artifacts/file-versions-types';
import type * as ReadService from '../main/artifacts/read-service';
import type * as ProjectRead from '../main/project-read-service';
import type * as GitService from '../main/git/git-service';
import type { listProjectsIndex } from '../main/artifacts/projects-index';
import type { renameArtifact, removeArtifactRecord } from '../main/artifacts/artifact-store';
import type { importFile } from '../main/artifacts/import-file';
import type { authorizeArtifactWrite } from '../main/artifacts/write-authorization';
import type { writeContextFile } from '../main/project-context';
import type { resolveConversations, readConversation } from '../main/chatsearch-index/refs-service';
import type { getPagesService } from '../main/pages/pages-service';
import type { ensureProjectCoalesced } from '../main/artifacts/project-manager';
import type { readFileHead } from '../main/fs-read-head';
import type { findFiles } from '../main/artifacts/find-files';
import type { ComputerFilesAnswer, ComputerPlaces } from './computer-files';
import type { ChatsearchReadRequest } from './chatsearch-refs';
import type { ContentSearchResponse } from './content-search-types';
import type { AutomationRun, AutomationSummary, AutomationTranscript } from './automation-types';
import type { PageFetchRequest, PageFileEntry, PageFilesRequest, PageFilesResult, PageProgramResult, PlaidResult, PageSocketCall, PageSocketOpenResult, PageSocketCallResult, PageVideoStartRequest, PageVideoCall, PageVideoStartResult } from './pages-types';

type Answer<F extends (...a: any[]) => any> = Awaited<ReturnType<F>>;
type PagesService = NonNullable<ReturnType<typeof getPagesService>>;
type PagesAnswer<K extends keyof PagesService> = PagesService[K] extends (...a: any[]) => infer R ? Awaited<R> : never;
/** The record's version event as the renderer sends it (see artifacts:append-version). */
type AppendVersionArgs = {
  path: string;
  kind: 'internal' | 'external';
  absolutePath: string | null;
  type: 'create' | 'edit' | 'delete' | 'read' | 'delivered';
  author: 'agent' | 'user';
  toolUseId?: string;
  comment?: boolean;
};
/** Ok, or a coded refusal the screen explains. */
type OkOrCode = { ok: true } | { ok: false; error: string };

export interface FilesChannelTypes {
  // ── Artifacts: reads (a phone may call these, behind its folder gate and size ceiling) ──
  'artifacts:list-session': { request: { sessionId: string; projectRoot: string }; response: Answer<typeof ReadService.listSessionFiles> };
  'artifacts:list-project': { request: { projectId: string; opts?: { withCount?: boolean } }; response: Answer<typeof ReadService.listProjectFiles> };
  'artifacts:list-all-files': { request: { projectId: string; opts?: { force?: boolean } }; response: Answer<typeof ReadService.listAllFiles> };
  'artifacts:list-folder': { request: { projectId: string; relDir: string; opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean } }; response: Answer<typeof ReadService.listFolder> };
  'artifacts:resolve-path': { request: { projectRoot: string; path: string; sessionId?: string }; response: Answer<typeof ReadService.resolveArtifactPath> };
  'artifacts:list-projects-index': { request: { withCounts?: boolean } | undefined; response: Answer<typeof listProjectsIndex> };
  /** `maxBytes` is set by the phone door's policy, never by a caller. */
  'artifacts:get': { request: { projectRoot: string; artifactId: string; full?: boolean; maxBytes?: number }; response: Answer<typeof ReadService.readArtifactText> };
  'artifacts:read-binary': { request: { absolutePath: string; maxBytes?: number; raw?: boolean; attachment?: boolean }; response: Answer<typeof ReadService.readArtifactBytes> };
  'artifacts:search-content': { request: { projectRoot: string; query: string }; response: Answer<typeof ReadService.searchArtifactContent> };
  'artifacts:check-existence': { request: { projectRoot: string; artifactIds: string[] }; response: Answer<typeof ReadService.checkArtifactExistence> };
  /** One of the two: the file being shown, or the folder being listed. */
  'artifacts:watch': { request: { projectRoot: string; artifactId?: string; relDir?: string }; response: { ok: boolean; error?: string } };
  'artifacts:unwatch': { request: { projectRoot: string; artifactId?: string; relDir?: string }; response: { ok: boolean } };
  /** The computer's own windows are never offered a download: they answer { ok:false, code:'not-remote' }. */
  'artifacts:download': { request: { absolutePath: string; projectRoot?: string; artifactId?: string }; response: unknown };
  // ── Artifacts: writes (the computer's windows only; a phone is refused) ──
  'artifacts:append-version': { request: { projectRoot: string; sessionId: string; args: AppendVersionArgs }; response: { ok: boolean; project: Awaited<ReturnType<typeof ensureProjectCoalesced>>['project'] } | { ok: false; error: 'not-a-file' } };
  'artifacts:rename': { request: { projectRoot: string; artifactId: string; newName: string }; response: Answer<typeof renameArtifact> };
  'artifacts:remove-record': { request: { projectRoot: string; artifactId: string }; response: Answer<typeof removeArtifactRecord> };
  'artifacts:versions': { request: { projectRoot: string; artifactId: string }; response: FileVersionList };
  'artifacts:restore-version': { request: { projectRoot: string; artifactId: string; versionId: string; confirmed?: boolean }; response: FileRestoreResult };
  'artifacts:save': {
    request: { projectRoot: string; projectId: string; projectName: string; artifactId: string; content: string; sessionId: string; baseMtimeMs?: number; confirmed?: boolean };
    response: { ok: true; mtimeMs?: number } | Exclude<Answer<typeof authorizeArtifactWrite>, { ok: true }> | { ok: false; error: string };
  };
  'artifacts:import-file': {
    request: { projectRoot: string; sourcePath: string; destDir: string; opts: { mode: 'move' | 'copy'; onCollision: 'replace' | 'keep-both' | 'skip'; disclosedCollisions?: string[] } };
    response: Answer<typeof importFile>;
  };
  'artifacts:include-external': { request: { projectRoot: string; absolutePath: string }; response: OkOrCode };
  'artifacts:exclude': { request: { projectRoot: string; canonicalPath: string }; response: OkOrCode };
  'artifacts:delete-project': { request: { projectId: string; deleteSidecar: boolean }; response: OkOrCode };
  // ── Project View ──
  'project:list-conversations': { request: { projectPath: string }; response: Answer<typeof ProjectRead.listConversations> };
  'project:repo-info': { request: { projectPath: string }; response: Answer<typeof ProjectRead.repoInfo> };
  'project:list-context': { request: { projectPath: string }; response: Answer<typeof ProjectRead.listContextFiles> };
  'project:read-context-file': { request: { projectPath: string; absolutePath: string }; response: Answer<typeof ProjectRead.readContext> };
  'project:write-context-file': { request: { projectPath: string; absolutePath: string; content: string }; response: Answer<typeof writeContextFile> };
  // ── Chat references ──
  'chatsearch:resolve': { request: { shortIds: string[] }; response: Answer<typeof resolveConversations> };
  'chatsearch:read': { request: ChatsearchReadRequest; response: Answer<typeof readConversation> };
  'chatsearch:search': { request: { query: string }; response: ContentSearchResponse };
  // ── Git (the computer's windows only) ──
  'git:file-status': { request: { projectRoot: string; relPath: string }; response: Answer<typeof GitService.gitFileStatus> };
  'git:file-review': { request: { projectRoot: string; relPath: string; logSkip?: number }; response: Answer<typeof GitService.gitFileReview> };
  'git:commit-file-diff': { request: { projectRoot: string; sha: string; relPath: string; prevPath?: string }; response: Answer<typeof GitService.gitCommitFileDiff> };
  'git:stage': { request: { projectRoot: string; relPath: string }; response: { ok: boolean; error?: string } };
  'git:unstage': { request: { projectRoot: string; relPath: string }; response: { ok: boolean; error?: string } };
  'git:commit': { request: { projectRoot: string; message: string; relPath?: string }; response: { ok: boolean; error?: string; timedOut?: true } };
  'git:discard': { request: { projectRoot: string; relPath: string }; response: { ok: boolean; error?: string } };
  'git:watch': { request: { projectRoot: string; relPath?: string }; response: { ok: boolean } };
  'git:unwatch': { request: { projectRoot: string; relPath?: string }; response: { ok: boolean } };
  // ── Pages ──
  'pages:list': { request: void; response: PagesAnswer<'listAndWatch'> };
  'pages:get': { request: { id: string; dataOnly?: boolean }; response: unknown };
  'pages:set-pinned': { request: { id: string; pinned: boolean }; response: unknown };
  'pages:set-data': { request: { id: string; data: unknown; edit?: unknown }; response: unknown };
  'pages:approve': { request: { id: string; keys: Record<string, string>; addresses?: Record<string, string>; folders?: Record<string, string>; acknowledgedPrograms?: string[] }; response: PagesAnswer<'approve'> | { ok: false; message: string } };
  'pages:remove-connection': { request: { id: string; connectionId: string }; response: PagesAnswer<'removeConnection'> };
  'pages:open-website': { request: { id: string; url: string; remember: boolean; open: boolean }; response: PagesAnswer<'openWebsite'> | { ok: false; message: string; pages: [] } };
  'pages:forget-open-site': { request: { id: string; site: string }; response: PagesAnswer<'forgetOpenSite'> };
  'pages:assistant-chats': { request: { id: string }; response: PagesAnswer<'assistantChatsOf'> };
  'pages:versions': { request: { id: string }; response: PagesAnswer<'listVersions'> };
  'pages:restore-version': { request: { id: string; at: number }; response: PagesAnswer<'restoreVersion'> };
  'pages:files': { request: { id: string; request: PageFilesRequest }; response: PageFilesResult };
  'pages:choose-folder': { request: void; response: { ok: true; token: string; display: string } | { ok: false; message?: string } };
  'pages:set-folder': { request: { id: string; connectionId: string; token: string }; response: PagesAnswer<'setFolder'> };
  'pages:forget-file': { request: { id: string; connectionId: string; fileId: string }; response: PagesAnswer<'forgetFile'> };
  'pages:list-folder': { request: { id: string; ask: string; folder: string }; response: { ok: true; entries: PageFileEntry[] } | { ok: false; message: string } };
  'pages:refresh': { request: { id: string }; response: PagesAnswer<'refresh'> };
  'pages:saved-keys': { request: void; response: PagesAnswer<'savedKeys'> };
  'pages:delete': { request: { id: string; deleteAutomations: string[] }; response: PagesAnswer<'deletePage'> };
  // ── Automations (pages-finish step 4): every change answers with the fresh list ──
  'automations:list': { request: void; response: AutomationSummary[] };
  'automations:runs': { request: { id: string }; response: AutomationRun[] };
  'automations:save': { request: { job: AutomationSummary }; response: AutomationSummary[] };
  'automations:set-enabled': { request: { id: string; enabled: boolean }; response: AutomationSummary[] };
  'automations:run-now': { request: { id: string }; response: AutomationSummary[] };
  'automations:stop': { request: { id: string }; response: AutomationSummary[] };
  'automations:answer': { request: { id: string; allow: boolean; note?: string; fromNowOn?: boolean }; response: AutomationSummary[] };
  'automations:remove': { request: { id: string }; response: AutomationSummary[] };
  'automations:transcript': { request: { id: string; runId: string; before?: number }; response: AutomationTranscript };
  'automations:page-start': { request: { pageId: string; job?: string; event?: string; data?: string }; response: { ok: boolean; message?: string } };
  'pages:delete-saved-key': { request: { service: string; address: string }; response: PagesAnswer<'deleteSavedKey'> };
  'pages:fetch': { request: { id: string; request: PageFetchRequest }; response: PagesAnswer<'fetch'> | { ok: false; reason: 'network'; message: string } };
  'pages:plaid': { request: { id: string; request: unknown }; response: PlaidResult };
  'pages:run-program': { request: { id: string; file: string; input: string }; response: PageProgramResult };
  'pages:stop-programs': { request: { id: string }; response: { ok: true } };
  // Live sockets and camera video. Main knows the caller itself, so rows carry no owner. Events come back as the
  // pages:socket-event push.
  'pages:socket-open': { request: PageSocketCall & { url: string }; response: PageSocketOpenResult };
  'pages:socket-send': { request: PageSocketCall & { socket: string; text: string }; response: PageSocketCallResult };
  'pages:socket-close': { request: PageSocketCall & { socket: string }; response: PageSocketCallResult };
  'pages:socket-ping': { request: PageSocketCall & { socket: string }; response: PageSocketCallResult };
  'pages:video-start': { request: PageVideoStartRequest; response: PageVideoStartResult };
  'pages:video-stop': { request: PageVideoCall; response: PageSocketCallResult };
  'pages:video-ping': { request: PageVideoCall; response: PageSocketCallResult };
  // ── Singles ──
  'fs:read-head': { request: { filePath: string; maxBytes?: number }; response: Answer<typeof readFileHead> };
  'fs:places': { request: { foldersOnly?: boolean }; response: ComputerPlaces };
  'fs:list': { request: { dir: string; foldersOnly?: boolean }; response: ComputerFilesAnswer };
  'fs:search': { request: { query: string; dir?: string; foldersOnly?: boolean }; response: ComputerFilesAnswer };
  /** Phone only: the attach button hands a file to the computer, which answers where it landed. */
  'file:upload': { request: { name?: string; data: string }; response: { path: string } | { error: string } };
  'fs:find-files': { request: { folder: string; query: string }; response: Answer<typeof findFiles> };
  'fs:save-pasted-text': { request: { text: string }; response: string | null };
}
