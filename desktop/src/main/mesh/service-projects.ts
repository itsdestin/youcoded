import type { LeftOut } from '../sync-spaces/git-transport';
// projects: one part of MeshService (service.ts). It holds its own state; the others are reached through `this.mesh`.
import { notesKey, settleNotes } from './claude-notes';
import path from 'path';
import { HOME_PROJECT_ID, NO_FOLDER_DIR_NAME, NO_FOLDER_PROJECT_ID } from '../../shared/no-folder';
import { ownNoFolder } from '../no-folder';
import { pathKey } from '../saved-folders';
import { toHex } from './crypto/bytes';
import { Link, type LinkFrame } from './link';
import { type ChatRow } from './chat-read';
import { defaultProjectFolder, transcriptCwds } from './transcript-place';
import { randomBytes } from 'crypto';
import type { CopyStep } from './move-chat';
import { offHolder } from './files/off-holder';
import { INTERNAL_PROJECT_IDS, PERSONAL_FILES_ID, PERSONAL_PAGES_ID, SPECIALISTS_ID, THEMES_ID } from './files/internal-projects';
import { gitHere } from './files/git-run';
import { liveStops, projectKey, stopKey, tokensOf } from './control/settings';
import { SET_PREFS_KEY } from './control/settings';
import fs from 'fs';
import { writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';
import { LARGE_FILE_BYTES } from './files/large';
import type { LargeRow } from './files/large-fetch';
import type { MeshLocateResult as LocateResult } from '../../shared/mesh-devices-types';
import { within } from './files/missing-words';
import { MeshFilesTransport } from './files/transport';
import { MeshProject } from './files/project';
import { githubProjectId, olderGitHubHistory, repositoryName } from './files/github-history';
import { FetchClient, FetchHolder, type HeldProject } from './files/fetch';
import { overlapsProject } from './files/fetch-place';
import { GROUP_FETCH } from './files/fetch-wire';
import { OtherProjects } from './other-projects';
import { PROJECT_REF, SuperHostProjects, readStatus, statusText, type SuperHostStatus, type WaitingProject } from './super-host-projects';
import { ProjectFetcher, type StopsSeen, type FetchEvent, type FetchFacts, type FetchFailure } from './files/fetcher';
import { ProjectIds } from './files/project-ids';
import { ProjectRefs, placeInside } from './files/project-refs';
import type { MeshOtherProject } from '../../shared/mesh-devices-types';
import { projectFolderIsHere } from './project-here';
import { renameNames, type NameChange, type RenameNamesResult } from './files/rename-names';
import { checkShareable, cannotShareWhy, realOrResolved } from './files/share-guard';
import { repoNameForSpace } from '../sync-spaces/space-manager';
import { UNWATCHED_PERSONAL } from '../sync-spaces/personal-folders';
import { assertOwnHiddenFolder, setMeshRoot, setMeshStopped, hasMeshMarker, hasOriginRemote, meshFolderIdentity, readMeshMarkerId, meshStoppedPaths } from './files/mesh-roots';
import { ensureYoucodedExcluded } from './files/git-exclude';
import { ProjectWatcher } from './files/watcher';
import type { SyncSpace } from '../sync-spaces/types';
import { writtenByYouCoded } from '../../shared/mesh-chat-kind';
import type { MeshService, RemoteCopy } from './service';

type ResetupResult = { ok: true } | { ok: false; reason: 'unknown-project' | 'not-needed' | 'folder-not-here' | 'folder-is-another-project' | 'not-running' | 'failed' };
/** Begins the token of a stop that only undoes a "sync it again" that came to nothing. */
const UNDO = 'u-';
/** The project a folder's mark names. WHY never one of the app's own folders: their ids are fixed, known names, so a downloaded folder's mark could name one. */
const projectMark = async (folder: string): Promise<string | null> => { const id = await readMeshMarkerId(folder); return id && !INTERNAL_PROJECT_IDS.has(id) ? id : null; };
/** A project id as a file name, as the save counter's file is named (files/project.ts). */
const projectFileName = (id: string): string => id.replace(/[^\w.-]/g, '_');

/** How long a quit waits for a project's sync round that is under way. */
const QUIT_ROUND_MS = 300;
const RUN = 'run:';
/** Which run of syncing a project is in, from its record of what was switched on again. */
const runOf = (onAgain: Parameters<typeof tokensOf>[0]): number => Math.max(0, ...tokensOf(onAgain).filter((t) => t.startsWith(RUN)).map((t) => Number(t.slice(RUN.length)) || 0));
/** The name of one of YouCoded's own projects (stopped and recorded by name too), from any device's path to it. */
function projectNameOf(folder: string): string | undefined {
  const [name, parent, root] = folder.split(/[\\/]/).filter(Boolean).reverse();
  return parent === 'Projects' && root === 'YouCoded' ? name : undefined;
}

export class MeshProjects {
  /** Project files carrier (mesh/files); null unless the fence allows it. */
  #files: MeshFilesTransport | null = null;
  /** "Copy this chat's project to this device" (files/fetch.ts, files/fetcher.ts): the folder-to-id registry, the answering side, the asking side and the job. All null unless project files run. */
  #projectIds: ProjectIds | null = null;
  #offNames: (() => void) | null = null;
  #fetchHolder: FetchHolder | null = null;
  #fetcher: ProjectFetcher | null = null;
  /** A super-host's own copying of the other devices' projects (super-host-projects.ts). */
  #superProjects: SuperHostProjects | null = null;
  #otherProjects: OtherProjects | null = null;
  superHostWaitingProjects(): WaitingProject[] { return this.#superProjects?.waiting() ?? []; }
  /** How the super-host says things stand (its own words to the group, so every device reads the same). */
  async superHostStatus(): Promise<SuperHostStatus | null> {
    const holder = this.mesh.superHostId();
    return holder ? readStatus((await this.mesh.settingsOf(SET_PREFS_KEY)).superHostStatus, holder) : null;
  }
  #catchingUp(): true | undefined {
    const copying = this.fetchActive().some((e) => e.type === 'progress' && e.phase !== 'waiting');
    return copying || this.mesh.chatOwner.fetchingChats() ? true : undefined;
  }
  async #publishSuperHostStatus(waiting: WaitingProject[]): Promise<void> {
    if (!this.mesh.holdsRole()) return;
    const restartRefused = (await this.mesh.o.restartRefused?.()) ?? false;
    const cur = (await this.mesh.settingsOf(SET_PREFS_KEY)).superHostStatus;
    const catchingUp = this.#catchingUp();
    const text = statusText(toHex(this.mesh.id.deviceId), { restartRefused, waiting, ...(catchingUp ? { catchingUp } : {}) });
    if (cur === text || (cur === undefined && !restartRefused && !waiting.length && !catchingUp)) return;
    await this.mesh.setSetting(SET_PREFS_KEY, 'superHostStatus', text);
    this.mesh.o.onPresenceChange?.();
  }
  #fetchClient: FetchClient | null = null;
  #fetchListeners = new Set<(e: FetchEvent & { chat: string | null }) => void>();
  /** The latest event of every copy still going (progress or waiting), so a window opened later can show the strip. Removed when the copy ends. */
  #fetchLast = new Map<string, FetchEvent & { chat: string | null }>();
  /** Folders of this device that are shared, with their project: what the answering side serves from. */
  readonly #sharedProjects = new Map<string, HeldProject>();
  /** Projects that should be syncing here and could not be started (id -> folder): they carry the "Sync problem" mark. */
  readonly #unsynced = new Map<string, string>();
  readonly #projectRefs = new ProjectRefs();
  /** Folders (fold keys) a copy request is sharing that the list did not name before it: the only ones its undo may take back off the list. */
  readonly #addedByRequest = new Set<string>();
  /** How to take back a list entry that sharing a folder added (used only when a request is undone). */
  readonly #unlist = new Map<string, () => void>();
  /**
   * Folders the Mesh carries for the app itself and that are NOT the person's projects (today: the personal Pages folder). They are registered like any shared folder (one carrier, one history), but every list of projects leaves them out:
   * the project lists, "needs attention", "Restore deleted files", the chats-by-project map and what another device may ask to copy. A folder that appeared in those lists would read as a project the person never made.
   */
  async #unsharedManagedList(ids: ProjectIds): Promise<Array<{ id: string; name: string; folder: string }>> {
    const out: Array<{ id: string; name: string; folder: string }> = [];
    for (const folder of this.mesh.o.managedProjects?.() ?? []) {
      const real = await realOrResolved(folder);
      if (this.heldAt(real) || !(await projectFolderIsHere(real))) continue;
      const marked = await this.markedIdFor(real, ids);
      if (marked && 'duplicate' in marked) continue;
      const id = marked ? marked.id : await ids.previewFor(real);
      // stopped or removed here: the stop already says what the others see
      if ((await this.readStop(id)) !== null) continue;
      out.push({ id, name: path.basename(real), folder: real });
    }
    return out;
  }
  async #unsharedManaged(ids: ProjectIds, ref: string): Promise<{ id: string; name: string; folder: string } | null> {
    return (await this.#unsharedManagedList(ids)).find((p) => p.id === ref.slice(PROJECT_REF.length)) ?? null;
  }
  #listedProjects(): HeldProject[] { return [...this.#sharedProjects.values()].filter((h) => !INTERNAL_PROJECT_IDS.has(h.id)); }
  /** Project folders of THIS device registered for project-file sharing (the only fact the app has about whether a project's files travel). */
  readonly #sharedFolders = new Set<string>();
  /** Folders being registered right now (key: the real folder, case-folded where the disk folds): a second call for the same folder gets the same answer. */
  readonly #registering = new Map<string, Promise<MeshProject>>();
  /** One folder watch per shared project: a local save starts a round (files/watcher.ts). */
  readonly #projectWatchers = new Map<string, ProjectWatcher>();
  /** Per folder (by name key): which hidden parts already existed before a request began sharing it (so its undo removes only what the request itself made). */
  readonly #madeByRequest = new Map<string, { sync: boolean; files: boolean }>();
  /** The folder's identity (device and file number) when the sharing check looked at it. */
  readonly #verified = new Map<string, { dev: number; ino: number }>();

  /** Create the folder, load (or, on first enable, create) the identity, load the roster, and go live if already in a set. */
  /** Why project files are not running on this device (null = they are, or were never asked for). Machine name only. */
  #filesOffReason: string | null = null;
  filesOffReason(): string | null { return this.#filesOffReason; }
  /** Project changes written here that have not gone: folders with a save no round has taken, and updates on their way to a connected device. */
  filesUnsent(): number { return [...this.#projectWatchers.values()].filter((w) => w.busy).length + [...this.#sharedProjects.values()].filter((h) => h.project.sending || h.project.leftBehind).length; }
  flushFiles(): void { for (const h of this.#sharedProjects.values()) h.project.keepNow(); for (const w of this.#projectWatchers.values()) w.flush(); }
  /** Devices that are off and hold newer files of the project at `folder` than this one has (their names): for the screens, and for a chat before the assistant works there. */
  async newerFilesElsewhere(folder: string): Promise<string[]> {
    const p = this.#files?.projectHolding(folder);
    if (!p) return [];
    const newer = await p.newerElsewhere();
    return this.mesh.roster.activeDevices().filter((d) => newer.includes(toHex(d.deviceId))).map((d) => d.name);
  }
  #offSleep: (() => void) | null = null;
  stopTimers(): void {
    this.#offSleep?.(); this.#offSleep = null;
    this.#absentTimer?.cancel(); this.#absentTimer = null; this.#absent.clear();
  }
  async stop(): Promise<void> {
    // WHY before the store closes: a copy in progress is cancelled (and its half removed) and a prepared copy for another device is deleted, so nothing of them is left on disk
    // WHY first: a registration still under way would otherwise put up its watch after the others were closed, and go on writing into a stopped set
    this.#closed = true;
    const soon = <T>(work: Promise<T>): Promise<unknown> => (this.mesh.quitting ? Promise.race([work, new Promise<void>((r) => { setTimeout(r, QUIT_ROUND_MS).unref?.(); })]) : work);
    // (only a stop for good: a switch of set waits for no registration, which may itself be waiting for the switch; one that ends late throws on the restart)
    if (this.mesh.halted) await soon(Promise.allSettled([...this.#starting]));
    // WHY a quit gives a round in progress only a moment: it can take many seconds on a big project, and one cut short is finished at the next start (project.ts recovers a half-applied update)
    // (at a quit a round gets its moment first: a short save still goes out)
    const stopping = [...this.#sharedProjects.values()]; const endSaves = (): void => { for (const h of stopping) h.project.endSave(); };
    if (!this.mesh.quitting) endSaves();
    const rounds = Promise.all([...this.#projectWatchers.values()].map((w) => w.stop())); this.#projectWatchers.clear();
    // (work from the other devices is not the watch's: each project's own queue is waited for too)
    await soon(Promise.all([rounds, ...[...this.#sharedProjects.values()].map((h) => this.within(h.project.idle(), 60_000, undefined))]));
    endSaves();
    this.#superProjects?.stop(); this.#superProjects = null; this.#fetcher?.suspendAll(); await this.#fetcher?.idle().catch((cause) => reportFailure({ what: 'finish cancelling a project copy when the mesh stops', cause, where: 'mesh.service' })); await this.#fetchHolder?.shutdown().catch((cause) => reportFailure({ what: 'remove a prepared project copy when the mesh stops', cause, where: 'mesh.service' }));
  }
  stopFiles(): void {
    this.#files?.stop();
  }
  release(): void {
    // WHY told: a stopped Mesh owns no folder, or the older sync (put back in this same run) would go on leaving these projects out
    for (const folder of this.#sharedFolders) setMeshRoot(folder, false);
  }
  reset(): void {
    this.#closed = false;
    this.#offNames?.(); this.#offNames = null;
    this.#files = null; this.#projectIds = null; this.#fetchHolder = null; this.#fetchClient = null; this.#fetcher = null;
    this.#sharedProjects.clear(); this.#unsynced.clear(); this.#addedByRequest.clear(); this.#registering.clear(); this.#sharedFolders.clear();
  }

  /** Claude's notes about a project of the person's (claude-notes.ts): the folder is this computer's own record of where the project is, never anything read in it. */
  private async settleProjectNotes(projectId: string, folder: string): Promise<void> {
    const claudeProjects = this.mesh.o.chatRoots?.find((r) => r.runtime === 'claude-code')?.dir;
    const newest = this.mesh.chatOwner.newest;
    if (!claudeProjects || !newest || INTERNAL_PROJECT_IDS.has(projectId)) return;
    await settleNotes({ folder, claudeProjects, projectId, record: path.join(this.mesh.dir, 'files', 'notes', `${notesKey(projectId).slice(10)}.json`), all: (k) => newest.all(k), set: (k, n, v) => newest.set(k, n, v), log: (note) => this.mesh.o.log('files', { note }), self: toHex(this.mesh.id.deviceId) });
  }

  start(link: Link): void {
    if (this.mesh.o.files?.env.YOUCODED_MESH_FILES === '1') {
      // WHY skipped, not failed: without programs there is no git, and project history and copies are built on it (no git-free way to keep a project's files in step exists in this design).
      // The reason is recorded so "why are project files off here" has an answer; every other part of the Mesh keeps running.
      if (this.mesh.o.canRunPrograms === false) { this.#filesOffReason = 'cannot-run-programs'; this.mesh.o.log('files-off', { reason: 'cannot-run-programs' }); this.startNamesOnly(link); }
      else this.startFilesNow(link);
    }
  }
  // WHY the name too: YouCoded's own projects are stopped and removed by name, which a device that is off cannot have told us itself
  private async stoppedByName(folder: string): Promise<boolean> {
    const [name, parent, root] = folder.split(/[\\/]/).filter(Boolean).reverse();
    if (parent !== 'Projects' || root !== 'YouCoded') return false;
    const s = await this.mesh.settingsOf(projectKey(name));
    return liveStops(s).length > 0 || s.removed === true;
  }
  /** The other devices' projects by name, on a device that cannot hold their files: asking for names needs no git, and an empty Projects page would read as the projects being lost. */
  private startNamesOnly(link: Link): void {
    const selfHex = toHex(this.mesh.id.deviceId);
    const client = this.#fetchClient = new FetchClient({ link, heard: this.mesh.deviceOwner.heardAt, log: this.mesh.o.log, isOnline: async (h) => (await this.mesh.devicesOnline()).includes(h) });
    this.#otherProjects = new OtherProjects({
      file: path.join(this.mesh.dir, 'files', 'other-projects.json'),
      members: () => this.mesh.roster.activeDevices().map((d) => ({ id: toHex(d.deviceId), name: d.name })).filter((d) => d.id !== selfHex),
      online: () => this.mesh.devicesOnline(),
      list: (h) => client.list(h),
      goneFrom: async () => null, size: async () => null, hidden: (p) => this.stoppedByName(p.folder),
    }, () => this.mesh.now());
  }
  /** What a summary says about the project a folder of this device is in (nothing when it is in none). */
  async projectOfDir(dir: string | null): Promise<{ projectId?: string; projectDir?: string; projectRel?: string }> {
    if (!dir || !path.isAbsolute(dir)) return {};
    // WHY named like a project: the other devices learn that this path, whatever it looks like on them, means their own No folder
    const own = path.join(this.mesh.o.userData, NO_FOLDER_DIR_NAME);
    if (this.isNoFolder(dir) || await realOrResolved(dir).catch(() => dir /* benign: compared as recorded */) === await realOrResolved(own).catch(() => own /* benign: not made yet */)) {
      return { projectId: NO_FOLDER_PROJECT_ID, projectDir: dir, projectRel: '' };
    }
    if (this.isHomeFolder(dir)) return { projectId: HOME_PROJECT_ID, projectDir: dir, projectRel: '' };
    const ids = this.#projectIds; if (!ids) return {};
    const listed = await ids.all().catch(() => [] as Array<[string, string]>); // benign: an unreadable list is reported at start
    const real = await realOrResolved(dir).catch(() => path.resolve(dir)); // benign: a folder that is gone is compared as recorded
    let best: { id: string; rel: string; depth: number } | null = null;
    for (const [id, folder] of listed) {
      if (INTERNAL_PROJECT_IDS.has(id)) continue;
      const rel = placeInside(folder, real) ?? placeInside(folder, dir);
      if (rel !== null && (!best || folder.length > best.depth)) best = { id, rel, depth: folder.length };
    }
    return best ? { projectId: best.id, projectDir: dir, projectRel: best.rel } : {};
  }
  /** Is this project folder of this device shared with the other devices (project files)? Only a folder that was registered is. */
  /** Large files of the synced project at `folder` that are not on this device. Null: that folder is not a synced project. */
  async largeFiles(folder: string): Promise<ReturnType<MeshFilesTransport['large']['rows']> | null> {
    const at = this.#files?.projectAt(folder);
    if (!at) return null;
    await this.#files!.large.refresh(at.o.projectId);
    const rows = this.#files!.large.rows(at.o.projectId);
    this.lookAtProjects();   // the project's chip may have to change with what was just found
    return Promise.all(rows.map(async (r) => {
      const from = r.state === 'cant-now' && !r.refused ? await this.#offHolder(at, r.path) : null;
      return from ? { ...r, from } : r;
    }));
  }
  async #offHolder(at: { addedBy(rel: string): Promise<string | null> }, rel: string): Promise<string | null> {
    const on = this.mesh.deviceOwner.onNow();
    if (!on) return null;
    const others = this.mesh.roster.activeDevices().filter((d) => !d.deviceId.equals(this.mesh.id.deviceId)).map((d) => ({ id: toHex(d.deviceId), name: d.name }));
    return offHolder(others, on, () => at.addedBy(rel), (id) => this.mesh.seen.get(id) ?? this.mesh.seen.firstSeen(id));
  }
  /** The synced project that holds `file`, with its files that are not here and, for a file inside it, that file's path in the project. */
  async missingAt(file: string): Promise<{ folder: string; rel: string | null; rows: LargeRow[] } | null> {
    const at = this.#files?.projectHolding(file);
    if (!at) return null;
    const r = await this.largeFiles(at.o.space.root);
    return { folder: at.o.space.root, rel: within(at.o.space.root, file), rows: r ?? [] };
  }
  async largeFile(what: 'get' | 'stop', folder: string, rel: string): Promise<boolean> {
    const at = this.#files?.projectAt(folder);
    if (!at) return false;
    const id = at.o.projectId;
    if (what === 'get') return this.#files!.large.get(id, rel);
    return this.#files!.large.stopOne(id, rel);
  }
  projectShared(folder: string | null): boolean { return !!folder && this.#sharedFolders.has(folder); }
  /** Is this chat's project a folder here that COULD be kept in step and is not? False while project files are off, and for a folder that is never shared (the home folder): there would be nothing to offer. */
  async projectNeedsSync(row: ChatRow): Promise<boolean> {
    if (!this.#files || !row.project) return false;
    const local = path.resolve(await this.localProjectFolder(row.project) ?? row.project);
    return !this.#sharedFolders.has(local) && (await this.shareVerdict(local, row)).ok;
  }
  // ---------------------------------------------------------------- project files over the mesh (design 5.7): engine only, no screen, no setting
  private startFilesNow(link: Link): void {
    const selfHex = toHex(this.mesh.id.deviceId);
    this.#files = new MeshFilesTransport({
      deviceName: this.mesh.o.deviceName, selfId: selfHex, link, now: () => this.mesh.now(), trash: this.mesh.o.trashItem, replaced: this.mesh.o.replacedFile, counterDir: path.join(this.mesh.dir, 'files', 'seen'),
      // phones fetch a large file only when it is asked for (owner decision); so nothing downloads by itself on mobile data
      autoLarge: this.mesh.o.platform !== 'android', largeFileBytes: LARGE_FILE_BYTES,
      // the roster minus this device and removed ones (activeDevices already leaves removed devices out)
      peers: () => this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== selfHex),
      // WHY the relay's list of who is connected: a project's files go only to a device that is on right now (live), never into the relay's storage; a carrier that cannot say counts as on
      online: (h) => this.mesh.deviceOwner.onNow()?.includes(h) ?? true,
      mayKeep: async () => (await this.mesh.deviceOwner.cloudCaching()) && !this.mesh.deviceOwner.keepers().some((h) => h === selfHex || (this.mesh.deviceOwner.onNow()?.includes(h) ?? false)),
      holding: async () => ({ server: await this.mesh.deviceOwner.cloudCaching(), superHosts: this.mesh.deviceOwner.keepers() }),
      onEvent: (e) => this.mesh.o.log(`files-${e.type}`),
      log: (m) => this.mesh.o.log('files', { note: m.slice(0, 80) }),
    });
    this.#offSleep?.();
    this.#offSleep = this.mesh.o.sleepEvents?.(() => this.flushFiles()) ?? null;
    // a project's name from another device (renameProject)
    this.#offNames?.();
    const named = stopKey('');
    this.#offNames = this.mesh.onRecordChange((key) => {
      for (const s of this.#sharedProjects.values()) if (key === notesKey(s.id)) this.mesh.bg("take in Claude's notes from another computer (taken at the next save)", this.settleProjectNotes(s.id, s.folder));
      if (!key.startsWith(named)) return;
      for (const s of this.#sharedProjects.values()) if (s.id === key.slice(named.length)) this.mesh.bg('show the new name of a project (it is shown at the next start)', this.showProjectName(s.id, s.folder));
    });
    // "copy this chat's project": its live group is followed, and the three parts are built here (they only do something when a frame or a call reaches them)
    link.follow(GROUP_FETCH);
    const home = this.mesh.o.homeFolder;
    const ids = new ProjectIds(path.join(this.mesh.dir, 'files', 'project-ids.json'), undefined, this.#projectRefs); this.#projectIds = ids;
    const isMember = (h: string): boolean => this.mesh.isMember(h);
    this.#fetchHolder = new FetchHolder({
      link, isMember, online: (h) => this.mesh.deviceOwner.onNow()?.includes(h) ?? true, home: home ?? '', log: this.mesh.o.log, workDir: path.join(this.mesh.dir, 'files', 'survey'), survey: { largeBytes: LARGE_FILE_BYTES },
      port: {
        folderTrusted: async (folder) => (await this.mesh.o.folderTrust?.says(folder)) ?? false,
        projectOfChat: async (chat) => {
          if (chat.startsWith(PROJECT_REF)) {
            const held = this.#listedProjects().find((h) => h.id === chat.slice(PROJECT_REF.length));
            return held ?? ((await this.#unsharedManaged(ids, chat)) ? 'not-shared' : 'no-project');
          }
          const row = (await this.mesh.chats(chat)).find((r) => r.chatId === chat);
          if (!row || row.deleted) return 'no-such-chat';
          if (!row.project) return 'no-project';
          return this.heldContaining(await realOrResolved(await ids.resolve(row.project))) ?? 'not-shared';
        },
        // WHY the folder is not counted among the shared ones: it would always overlap itself. Nothing is written; the verdict is the one the request would get.
        heldRefusal: async (chat, held) => {
          const row = (await this.mesh.chats(chat)).find((r) => r.chatId === chat); if (!row) return null;
          const v = await this.shareVerdict(await realOrResolved(held.folder), row, { ownShared: true });
          return v.ok ? null : cannotShareWhy(v.why);
        },
        projectById: (id) => this.#listedProjects().find((h) => h.id === id) ?? null,
        allProjects: () => this.#listedProjects(),
        unlisted: () => this.#unsharedManagedList(ids),
        usedAt: (folder) => this.mesh.o.folderUsedAt?.(folder),
        counts: async (folder) => this.mesh.o.folderCounts?.(folder),
        unsharedOfChat: async (chat) => {
          if (chat.startsWith(PROJECT_REF)) return (await this.#unsharedManaged(ids, chat)) ?? 'no-project';
          const row = (await this.mesh.chats(chat)).find((r) => r.chatId === chat);
          if (!row || row.deleted) return 'no-such-chat';
          if (!row.project) return 'no-project';
          // WHY the chat's own record, resolved the same way as everywhere else (a copy kept at another path): never a path that came over the wire
          const recorded = path.resolve(await ids.resolve(row.project));
          if (!(await projectFolderIsHere(recorded))) return 'no-project';
          const v = await this.shareVerdict(recorded, row);
          if (!v.ok) { this.mesh.o.log('files', { note: `not shared: ${v.why}` }); return { refusal: 'cannot-share' as const, why: cannotShareWhy(v.why) }; }
          // WHY the REAL folder from here on: it is what is looked at, registered and remembered, so a link can never point the sharing somewhere else
          // WHY the mark's id first (M1): a folder whose hidden mark already names a project keeps THAT id (a crash before the registry was written, a reset profile, a moved folder); a copy of a shared folder is refused
          const marked = await this.markedIdFor(v.real, ids);
          if (marked && 'duplicate' in marked) return { refusal: 'cannot-share' as const, why: 'overlaps-shared-project' as const };
          const id = marked ? marked.id : await ids.previewFor(v.real);
          // removed here: another device's ask does not bring it back. A STOPPED one is offered like one never synced: only the person's Enable sync lifts the stop (and `share` waits for that)
          if ((await this.readStop(id))?.removed) return { refusal: 'cannot-share' as const, why: cannotShareWhy('stopped-here') };
          return { id, folder: v.real, name: path.basename(v.real) };
        },
        // WHY no watcher yet: the first round would send the whole history and compete with the copy being cut for this very request; the watcher starts once the copy is kept (keep)
        share: async (folder, id) => {
          const real = await realOrResolved(folder);
          try {
          if (await ids.lookup(real)) this.#addedByRequest.delete(this.foldKey(real)); else this.#addedByRequest.add(this.foldKey(real));
          // WHY remembered BEFORE anything is written: what this request creates is the only thing its undo may remove (a history that was already there stays)
          if (!this.#madeByRequest.has(this.foldKey(real))) this.#madeByRequest.set(this.foldKey(real), await this.existingHidden(real));
          const stopped = (await this.readStop(id)) !== null || (await this.stoppedById(id));
          // WHY waited for: the asking device's "sync it again" record can arrive a moment after its request
          for (let n = 0; stopped && n < 50 && (await this.stoppedById(id)); n++) await new Promise<void>((r) => setTimeout(r, 200));
          await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id, { watch: false });
          if (stopped) await this.dropStop(id, real);
          const h = this.heldAt(folder); if (!h) throw new Error('the folder was not shared'); return h;
          } catch (e) { await this.removeMadeByRequest(real); throw e; }
        },
        keep: async (folder, id) => { await this.claimId(ids, id, folder); this.#madeByRequest.delete(this.foldKey(await realOrResolved(folder))); this.startWatcher(folder); },
        // WHY only what this request added: a listed project can be "not running yet" (a start-up still under way), and the undo of its failed copy took it off the list for good
        unshare: async (folder) => {
          if (!this.#addedByRequest.delete(this.foldKey(await realOrResolved(folder)))) return;
          await this.unshareFolder(folder); await ids.forget(folder); await this.removeMadeByRequest(folder);
          this.#unlist.get(this.foldKey(await realOrResolved(folder)))?.();
        },
      },
    });
    this.#fetchClient = new FetchClient({ link, heard: this.mesh.deviceOwner.heardAt, log: this.mesh.o.log, isOnline: async (h) => (await this.mesh.devicesOnline()).includes(h) });
    // WHY no fetcher without a home folder: a copy cannot be placed "the same place relative to home" without one; every call then answers `off`
    if (home) this.#fetcher = new ProjectFetcher({
      client: this.#fetchClient, ids, home, selfHex, autoLarge: this.mesh.o.platform !== 'android', folderIsHere: (x) => (this.mesh.o.projectIsHere ? this.mesh.o.projectIsHere(x) : projectFolderIsHere(x)), journal: path.join(this.mesh.dir, 'files', 'fetch-jobs.json'),
      // WHY the chat is added here: the engine's events name only the job, but the strip belongs to a chat (also after a restart, when the window never started the job)
      emit: (e) => {
        const chat = this.#fetcher?.chatOf(e.job) ?? this.#fetchLast.get(e.job)?.chat ?? null;
        const full = { ...e, chat };
        if (e.type === 'progress') this.#fetchLast.set(e.job, full); else { this.#fetchLast.delete(e.job); if (chat) this.#fetchEnded.set(chat, full); }
        for (const cb of this.#fetchListeners) cb(full);
        if (e.type !== 'progress') this.#superProjects?.soon(); // the next project
      },
      log: this.mesh.o.log,
      port: {
        stopsSeen: async (project, folder) => (await this.stopsSeen(project, projectNameOf(folder))) ?? this.stopsKeptOn(project, projectNameOf(folder)),
        // WHY the stops made since the press are looked at: one that only undid another device's press (UNDO) is not a person's Stop, and must not end a press still waiting its turn
        switchOnAgain: async (project, folder, at) => {
          const name = projectNameOf(folder); const undone = (await this.stopsSeen(project, name))?.seen.filter((t) => t.startsWith(UNDO)) ?? [];
          await this.switchOnAgain(project, name, { seen: [...at.seen, ...undone], byName: at.byName });
        },
        stopAgain: (project, folder, byName) => this.stopAgain(project, byName ? projectNameOf(folder) : undefined),
        chatFolder: async (chat) => { if (chat.startsWith(PROJECT_REF)) return this.#superProjects?.folderOf(chat) ?? (await this.#otherProjects?.folderOf(chat)) ?? null; const row = (await this.mesh.chats(chat)).find((r) => r.chatId === chat); return !row || row.deleted ? 'no-such-chat' : (row.project || null); },
        holders: async (chat) => {
          const online = new Set(await this.mesh.devicesOnline());
          let host: string | null = null;
          try { const d = await this.mesh.hostChange.decision(chat); const h = d.versions[d.main]?.host; host = typeof h === 'string' ? h : null; } catch { /* benign: the host is only used to ask it first */ }
          const others = this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== selfHex);
          const on = others.filter((h) => online.has(h)).sort((a, b) => (a === host ? -1 : b === host ? 1 : 0));
          return { online: on, offlineCount: others.length - on.length, host };
        },
        trustFolder: async (folder) => this.mesh.o.folderTrust?.record(folder),
        isOnline: async (h) => (await this.mesh.devicesOnline()).includes(h),
        nameOf: (h) => this.mesh.roster.activeDevices().find((d) => toHex(d.deviceId) === h)?.name ?? null,
        tempProject: (root, projectId) => new MeshProject({
          space: { id: `project:${projectId}`, kind: 'project', root }, projectId, unpacking: true, deviceName: this.mesh.o.deviceName, selfId: selfHex, group: `project:${projectId}`, peers: () => [], now: () => this.mesh.now(), log: (m) => this.mesh.o.log('files', { note: m.slice(0, 80) }),
          // a copy being unpacked has no link: nothing is sent from it
          link: { sendLive: () => false },
        }),
        syncedFolders: () => [...this.#sharedProjects.keys()],
        releaseGone: () => this.releaseGone(),
        goneAt: (project) => this.goneFolder(project),
        // WHY claimed first: refused while the project's old folder still works; a moved or deleted one gives up the record
        joinExisting: async (folder, projectId) => { await this.claimId(ids, projectId, path.resolve(folder)); return this.joinExisting(projectId, path.resolve(folder)); },
        markedFolder: (project) => this.markedFolder(project),
        noteProblem: (folder, reason) => { this.heldAt(path.resolve(folder))?.project.noteAttention(reason); this.#tellAttention(); },
        registerSync: async (folder, projectId) => { await this.registerProject({ id: `project:${projectId}`, kind: 'project', root: path.resolve(folder) }, projectId, { chosen: true }); },
      },
    });
    const client = this.#fetchClient;
    const onThisDevice = async (id: string): Promise<boolean> => {
      // WHY the folder and not the registration: a project whose folder was deleted stays registered while the app runs, and must be offered again (only ever offered: a person's press fetches)
      const at = this.#listedProjects().find((h) => h.id === id)?.folder ?? (await ids.folderOf(id)); return at !== null && (await projectFolderIsHere(at));
    };
    if (home) this.#otherProjects = new OtherProjects({
      file: path.join(this.mesh.dir, 'files', 'other-projects.json'),
      members: () => this.mesh.roster.activeDevices().map((d) => ({ id: toHex(d.deviceId), name: d.name })).filter((d) => d.id !== selfHex),
      online: () => this.mesh.devicesOnline(),
      list: (h) => client.list(h),
      goneFrom: (id) => this.goneFolder(id),
      size: async (h, ref) => { const r = await client.ask(h, ref); return r.ok ? (r.info.bytes ?? 0) + (r.info.largeBytes ?? 0) : null; },
      hidden: async (p) => {
        // WHY a project only removed from THIS device stays listed: turning it on here is the person's act that brings it back
        const stop = await this.readStop(p.id);
        // WHY the mark is looked for: a stopped folder the person has since deleted is not on this device, and must be listed again once the project is on again
        if ((stop && !stop.removed && (await readMeshMarkerId(stop.folder ?? '')) === p.id) || (await onThisDevice(p.id)) || (await this.stoppedById(p.id))) return true;
        return this.stoppedByName(p.folder);
      },
    }, () => this.mesh.now());
    if (home) this.#superProjects = new SuperHostProjects({
      holdsRole: () => this.mesh.holdsRole(),
      catchingUp: () => this.#catchingUp() === true,
      online: async () => (await this.mesh.devicesOnline()).filter((h) => h !== selfHex && this.mesh.isMember(h)),
      list: (h) => client.list(h),
      // WHY removed counts here too: nobody is at this screen to choose it again
      have: async (id) => (await this.readStop(id)) !== null || (await onThisDevice(id)),
      start: async (ref) => this.#fetcher?.start(ref, this.mesh.o.copyBesideExisting ? 'beside' : undefined) ?? { ok: false, failure: { reason: 'off' } },
      timer: (fn, ms) => this.mesh.clock.setTimeout(fn, ms) as { cancel(): void },
      nameOf: (h) => this.mesh.roster.activeDevices().find((d) => toHex(d.deviceId) === h)?.name ?? '',
      publish: (waiting) => this.#publishSuperHostStatus(waiting),
    });
    // WHY after the window is up and not here in line (performance rule 14): a copy cut short by a crash is cleaned up, and every folder this device shares is registered again
    this.mesh.bg('clean up a project copy that a crash cut short, and register the shared folders again', this.restoreSharedFolders(ids));
  }
  private async restoreSharedFolders(ids: ProjectIds): Promise<void> {
    // WHY wrapped: a failed sweep (an unreadable list, a disk error) must never skip registering the shared folders below
    try { await this.#fetcher?.sweep(); } catch (cause) { reportFailure({ what: 'clean up or continue project copies after a restart', cause, where: 'mesh.service' }); }
    // WHY only now: a look before the sweep could take a half-placed copy for someone else's folder and make another beside it
    this.#superProjects?.start();
    // WHY caught: an unreadable list is left exactly as it is, and the step below still marks the projects it named
    for (const [id, listedAt] of await ids.all().catch((cause) => { reportFailure({ what: 'read the list of projects this device syncs', cause, where: 'mesh.service' }); return [] as Array<[string, string]>; })) {
      if (id === THEMES_ID) continue;   // the switch decides: its owner asks again at every start
      // WHY asked again for each one: this list was read before a long loop, and a chat may have moved a record since
      const folder = (await this.folderNow(ids, id)) ?? listedAt;
      // WHY: a folder at the remembered place that is not this project's (no mark of ours, or another project's) is never written into or adopted at a restart
      const seen = await this.lookAt(id, folder);
      if (seen !== 'ok') { await this.noteAbsent(id, folder, seen); continue; }
      if (this.#closed) return;
      // WHY a stop already known is carried out here, with its record: refused by registerProject instead, a switch-on arriving a moment later found no record to take up
      // (in turn with every other look at the stops: two at once would both set the history aside)
      const stop = this.#reconciling.then(async () => { const seen = await this.stopDecided(id); if (seen) await this.stopHere(folder, false, seen); return !!seen; });
      this.#reconciling = stop.then(() => undefined, () => undefined /* benign: the caller gets the failure from `stop` */);
      if (await stop) continue;
      if (folder !== (await ids.folderOf(id))) await this.claimId(ids, id, folder).catch((cause) => reportFailure({ what: 'note where a moved project folder is now', cause, where: 'mesh.service' }));
      // WHY through registerProject (idempotent, one at a time per folder): a request that shares the same folder while this runs gets the same project, never a second one
      await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id).catch((cause) => { this.#unsynced.set(id, folder); this.#tellAttention(); reportFailure({ what: 'share a project folder again after a restart (it stays shared; the next start tries again)', cause, where: 'mesh.service' }); });
    }
    // WHY caught apart: an unreadable project list must not stop the copies below from being swept
    try { await this.reconcileSyncedProjects(); } catch (cause) { reportFailure({ what: 'carry the synced projects over to device sync (the next start tries again)', cause, where: 'mesh.service' }); }
    // WHY after the folders are registered: kept copies are looked for in the shared projects
    await this.#fetchHolder?.sweepHeld([...this.#sharedProjects.values()]);
  }
  /** Registered projects whose folder is not there (renamed away, unplugged, deleted) at start or while running: reported once, kept registered, looked at again every minute and at every connect/hello. */
  readonly #absent = new Map<string, { folder: string; told: string; at?: number }>();
  #absentTimer: { cancel(): void } | null = null;
  private async noteAbsent(id: string, folder: string, why: 'missing' | 'unreadable' | 'empty' | 'other' | 'history-gone'): Promise<void> {
    const before = this.#absent.get(id)?.told;
    if (before !== why) reportFailure({ what: 'sync a project (its folder is not here, cannot be opened or is not this project\'s; it stays registered and is looked for again every minute)', cause: new Error(`project-root-gone:${why}`), where: 'mesh.files', scope: id });
    { const prev = this.#absent.get(id); this.#absent.set(id, { folder, told: why, at: prev?.told === why ? prev.at : this.mesh.now() }); this.#tellAttention(); }
    // WHY cleared first: the earlier answer must not stay listed beside the new one
    const held = this.heldAt(folder)?.project; if (before && before !== why) held?.clearAttention('project-root-gone'); held?.noteAttention(`project-root-gone:${why}`); this.armAbsent();
    this.lookAtProjects();   // the list of projects must be read again: an open page changes to the missing folder
  }
  private armAbsent(): void {
    // WHY also while projects are running (fifth live run, R7a): a renamed-away root of a RUNNING project gave no file event and no peer traffic for 4.5 minutes, so nothing looked; one cheap look per project each minute does not depend on either
    if (this.#absentTimer || (this.#absent.size === 0 && this.#sharedProjects.size === 0) || this.mesh.stopped) return;
    // WHY re-armed in `finally` (review S5): a look that threw used to end the loop for good
    this.#absentTimer = this.mesh.clock.setTimeout(() => {
      this.#absentTimer = null;
      void this.recheckAbsent().catch((cause) => reportFailure({ what: 'look again for a project folder that was not here', cause, where: 'mesh.files' })).finally(() => this.armAbsent());
    }, 60_000);
  }
  #absentRun: Promise<void> | null = null;
  /** `p`, or `dflt` when it has not answered in `ms` (a dead network share or a removable drive can hang a folder look for ever). */
  private async within<T>(p: Promise<T>, ms: number, dflt: T): Promise<T> {
    let t: { cancel(): void } | undefined;
    const late = new Promise<T>((res) => { t = this.mesh.clock.setTimeout(() => res(dflt), ms); });
    try { return await Promise.race([p, late]); } finally { t?.cancel(); }
  }
  /** What a look at one project's folder finds: 'ok', or why not. `unreadable` also when the look did not answer in time: a folder that cannot be asked is never "gone" or "empty". */
  private async lookAt(id: string, folder: string): Promise<'ok' | 'missing' | 'unreadable' | 'other' | 'history-gone'> {
    // WHY "gone" needs the disk to say there is nothing there: a refused or failed look is "cannot be opened", never gone and never "history lost"
    const notThere = (e: NodeJS.ErrnoException): boolean => e.code === 'ENOENT' || e.code === 'ENOTDIR';
    return this.within((async () => {
      if (!(await projectFolderIsHere(folder))) return fs.promises.stat(folder).then((st) => (st.isDirectory() ? 'unreadable' as const : 'missing' as const), (e: NodeJS.ErrnoException) => (notThere(e) ? 'missing' as const : 'unreadable' as const) /* benign: the answer IS the reason */);
      const ident = await meshFolderIdentity(folder, id);
      if (ident !== 'none') return ident === 'ok' ? 'ok' as const : 'other' as const;
      const refused = await fs.promises.readdir(path.join(folder, '.youcoded')).then(() => false, (e: NodeJS.ErrnoException) => !notThere(e) /* benign: the answer IS the reason */);
      return refused ? 'unreadable' as const : 'history-gone' as const;
    })(), 10_000, 'unreadable' as const);
  }
  /** One look at every running project, and at the ones that were told as absent. Never two at once (a second caller gets the run in progress, so nothing is reported twice). */
  /** `follow` false: a press is being handled (releaseGone). WHY: taking up a renamed folder first made Locate fail and "copy here" skip its "same project?" question. */
  recheckAbsent(follow = true): Promise<void> {
    if (this.#absentRun) return this.#absentRun;
    const run = this.recheckAbsentOnce(follow).finally(() => { this.#absentRun = null; });
    this.#absentRun = run; return run;
  }
  /** A registered project whose folder is back (the same one: mesh's marker and history, naming this project) is picked up again; a different folder at that path is never adopted and is said so, once. */
  private async recheckAbsentOnce(follow: boolean): Promise<void> {
    // running projects first: one look each (all at once); a root that is gone or is not this project's is noted (said once) and stays registered
    // WHY here too: a prepared copy of a project is let go within a minute of the asking device having it (see FetchHolder.sweepHeld)
    // WHY not awaited (review S8): one busy project's queue must not hold up the absent-folder check for all the others
    void this.#fetchHolder?.sweepHeld([...this.#sharedProjects.values()]).catch((cause) => reportFailure({ what: 'let go of prepared project copies that are no longer wanted', cause, where: 'mesh.files' }));
    const running = [...this.#sharedProjects.values()].filter((h) => !this.#absent.has(h.id));
    const seen = await Promise.all(running.map(async (h) => ({ h, r: await this.lookAt(h.id, h.folder) })));
    for (const { h, r } of seen) if (r !== 'ok') await this.noteAbsent(h.id, h.folder, r);
    for (const [id, a] of [...this.#absent]) {
      const ids = this.#projectIds;
      // WHY within: a hung drive must not end the minute look for good, and one bad record must not stop the others
      const now = follow && ids ? await this.within(this.folderNow(ids, id).catch(() => null /* benign: the old place is still looked at below */), 10_000, null) : null;
      // WHY the mark is read again: only this project's own folder is taken up, wherever the record says it is
      if (now && path.resolve(now) !== path.resolve(a.folder) && (await this.lookAt(id, now)) === 'ok') {
        await this.shareFolder(now).catch((cause) => reportFailure({ what: 'keep a moved project folder in step with the other devices', cause, where: 'mesh.service' }));
        continue;
      }
      // WHY decided anew every time: what an earlier look found (a slow drive, a delete still finishing) is never kept for good
      let r: Awaited<ReturnType<typeof this.lookAt>> | 'empty' = await this.lookAt(id, a.folder);
      // WHY: a folder that was told as empty or unreadable is back only when it has files / can be read again (else it would be "found" and reported again every minute)
      if (r === 'ok' && (a.told === 'empty' || a.told === 'unreadable')) {
        const names = await this.within(fs.promises.readdir(a.folder).catch(() => null /* benign: still unreadable */), 10_000, null);
        if (!names) r = 'unreadable'; else if (a.told === 'empty' && names.every((n) => n === '.youcoded')) r = 'empty';
      }
      if (r === 'ok') {
        this.#absent.delete(id); this.heldAt(a.folder)?.project.clearAttention('project-root-gone'); this.#tellAttention();
        // WHY a nudge: a project that stayed registered is picked up by a round now, not at the next safety poll
        this.#projectWatchers.get(this.foldKey(path.resolve(a.folder)))?.nudge();
        await this.registerProject({ id: `project:${id}`, kind: 'project', root: a.folder }, id).catch((cause) => { this.#absent.set(id, a); reportFailure({ what: 'share a project folder again after it came back', cause, where: 'mesh.files' }); });
      } else if (a.told !== r) {
        await this.noteAbsent(id, a.folder, r);
      }
    }
  }
  /** Before a person's copy: a project whose folder is gone lets go of its running registration, which would otherwise hold its own old place against the copy. It stays on record, and is taken up again if the folder returns. */
  private async releaseGone(): Promise<void> {
    await this.recheckAbsent(false);
    for (const a of [...this.#absent.values()]) if (a.told === 'missing' && this.heldAt(a.folder)) await this.unshareFolder(a.folder);
  }
  private async goneFolder(id: string): Promise<string | null> {
    const at = this.#listedProjects().find((h) => h.id === id)?.folder ?? (await this.#projectIds?.folderOf(id)) ?? null;
    return at !== null && !(await projectFolderIsHere(at)) ? at : null;
  }
  /** "Locate folder": the person chose where a project whose folder is gone now is. A folder carrying its mark is taken up; one without is joined only after a yes (`confirmed`); nothing is written before that.
   *  An empty folder is never joined: its missing files must not read as deletions. */
  async locateProject(id: string, chosen: string, confirmed = false): Promise<LocateResult> {
    const ids = this.#projectIds; const no = (reason: 'other-project' | 'unrelated' | 'empty' | 'failed'): LocateResult => ({ ok: false, reason });
    if (!ids || !this.#files || this.fetchActive().some((e) => e.chat === `${PROJECT_REF}${id}`)) return no('failed');
    try {
      await this.releaseGone();
      const old = await this.goneFolder(id);
      const real = await realOrResolved(chosen);
      const home = this.mesh.o.homeFolder;
      if (!old || !(await projectFolderIsHere(real)) || (home && placeInside(real, await realOrResolved(home)) !== null)) return no('failed');
      const mark = await readMeshMarkerId(real);
      if ((mark && mark !== id) || overlapsProject(real, [...this.#sharedProjects.keys()].filter((f) => f !== old && f !== real))) return no('other-project');
      if (!mark) {
        if ((await fs.promises.readdir(real)).every((n) => n === '.youcoded')) return no('empty');
        if (!confirmed) return no('unrelated');
      }
      const nickname = this.mesh.o.projectNickname?.get(old);
      await this.claimId(ids, id, real);
      if (mark && (await meshFolderIdentity(real, id)) === 'ok') await this.registerProject({ id: `project:${id}`, kind: 'project', root: real }, id, { chosen: true });
      else await this.joinExisting(id, real);
      this.#absent.delete(id); this.#tellAttention();
      if (path.resolve(old) !== path.resolve(real)) {
        this.mesh.o.unlistProject?.(old);
        if (nickname && nickname !== path.basename(old)) this.mesh.o.projectNickname?.set(real, nickname);
      }
      return { ok: true, folder: real };
    } catch (cause) {
      reportFailure({ what: 'take up a synced project in the folder the person chose for it', cause, where: 'mesh.service', scope: id });
      return no('failed');
    }
  }
  private foldsNames(): boolean { return process.platform === 'win32' || process.platform === 'darwin'; }
  private foldKey(p: string): string { return this.foldsNames() ? p.toLowerCase() : p; }
  /** The shared project at this REAL folder (compared the way this disk compares names), or null. */
  /** The shared project a folder is, or is inside. */
  private heldContaining(real: string): HeldProject | null {
    let best: HeldProject | null = null;
    for (const h of this.#listedProjects()) if (placeInside(h.folder, real) !== null && (!best || h.folder.length > best.folder.length)) best = h;
    return best ?? this.heldAt(real);
  }
  private heldAt(real: string): HeldProject | null { const k = this.foldKey(path.resolve(real)); for (const h of this.#sharedProjects.values()) if (this.foldKey(h.folder) === k) return h; return null; }
  /**
   * Carry the personal Pages folder between this person's devices as one more shared folder with a fixed id (the same on every device), through the project-files carrier: it merges files, keeps history, and makes a "(from device, date)" copy for
   * two edits of one file. Safe to call at every start (a folder already carried is returned as it is). The folder is made if it is not there. Two things are kept out of the carrier on purpose: `.pins` (which pages THIS device has pinned: per device, never
   * shared; a `.gitignore` inside the folder says so) and the history folder itself. Returns false when project files are not running here (the caller tries again at the next start).
   */
  async syncPersonalPages(folder: string): Promise<boolean> {
    if (!this.#files || !this.mesh.link) return false;
    await fs.promises.mkdir(folder, { recursive: true });
    // WHY a .gitignore and not a rule in the carrier: the staging step already honours a folder's own .gitignore, and a person who reads the folder sees why `.pins` does not travel. Written only when there is none (never over the person's own).
    // WHY the older sync is checked first and is NOT a failure (2026-12-19, review): while the older two-way sync still manages Personal (the switch-over has not finished) the folder cannot be shared by both, and registering throws. That is an expected state, not an error, and
    // it would have been reported at every start. The Pages folder simply waits; the start after the switch-over (when the older sync is push-only) registers it.
    if (await this.oldSyncClaims(folder)) { this.mesh.o.log('pages-wait-older-sync', {}); return false; }
    const gi = path.join(folder, '.gitignore');
    const line = '.pins/';
    const have = await fs.promises.readFile(gi, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (have === null) await fs.promises.writeFile(gi, `# This device's pinned pages stay on this device.\n${line}\n`, { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    // WHY appended when the person's own .gitignore lacks it (2026-12-19, review): their file stays theirs (nothing else is touched), but this device's pins must never be sent to the others
    else if (!have.split(/\r?\n/).some((l) => /^\/?\.pins\/?$/.test(l.trim()))) await fs.promises.appendFile(gi, `${have === '' || have.endsWith('\n') ? '' : '\n'}# This device's pinned pages stay on this device.\n${line}\n`);
    await this.registerProject({ id: `project:${PERSONAL_PAGES_ID}`, kind: 'project', root: folder }, PERSONAL_PAGES_ID, { seedRoot: true });
    return true;
  }
  /**
   * Carry the person's own files in ~/YouCoded/Personal between their devices, as Pages are. The app's folders there stay out (personal-folders.ts). Safe to call
   * at every start. False when project files are not running here, or the older two-way sync still owns the folder (the next start tries again).
   */
  async syncPersonalFiles(folder: string): Promise<boolean> {
    if (!this.#files || !this.mesh.link) return false;
    await fs.promises.mkdir(folder, { recursive: true });
    if (await this.oldSyncClaims(folder)) { this.mesh.o.log('personal-wait-older-sync', {}); return false; }
    await this.registerProject({ id: `project:${PERSONAL_FILES_ID}`, kind: 'project', root: folder }, PERSONAL_FILES_ID);
    return true;
  }
  /** Carry the helpers the person made, as Personal files are. seedRoot: each device may already have some, so they need a common start. */
  async syncSpecialists(folder: string): Promise<boolean> { return this.carryAppFolder(folder, SPECIALISTS_ID); }
  /** Carry installed themes while the switch is on; off stops carrying and leaves every file where it is. */
  async syncThemes(folder: string, on: boolean): Promise<boolean> {
    if (on) return this.carryAppFolder(folder, THEMES_ID);
    const real = await realOrResolved(folder);
    if (this.heldAt(real)?.id === THEMES_ID) await this.unshareFolder(folder);
    await this.#projectIds?.forget(real);
    return true;
  }
  private async carryAppFolder(folder: string, id: string): Promise<boolean> {
    if (!this.#files || !this.mesh.link) return false;
    await fs.promises.mkdir(folder, { recursive: true });
    if (await this.oldSyncClaims(folder)) return false;
    await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id, { seedRoot: true });
    return true;
  }
  /** Turn project sharing on for one folder of THIS device (a project this device chose to hold; nothing is downloaded otherwise). Returns the project to drive rounds with `pump()`. Throws when project files are not running.
   *  Registering a folder again returns the project it already has (WHY: the startup restore and a request can arrive together; two registrations of one folder would be two competing histories). */
  registerProject(space: SyncSpace, projectId: string, opt: { watch?: boolean; seedRoot?: boolean; chosen?: boolean } = {}): Promise<MeshProject> {
    if (this.#closed) return Promise.reject(new Error('project files are stopped'));
    const run = this.register(space, projectId, opt);
    this.#starting.add(run);
    const done = (): void => { this.#starting.delete(run); };
    void run.then(done, done);
    return run;
  }
  /** Set from stop() until the next start: nothing is registered or watched in between. */
  #closed = false;
  readonly #starting = new Set<Promise<unknown>>();
  private async register(space: SyncSpace, projectId: string, opt: { watch?: boolean; seedRoot?: boolean; chosen?: boolean }): Promise<MeshProject> {
    if (!this.#files || !this.mesh.link) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    // WHY the real folder: a link or a different spelling of the same folder must be one project, and the history is written where the folder REALLY is
    const real = await realOrResolved(space.root); const key = this.foldKey(real);
    const have = this.heldAt(real); if (have) { if (opt.watch !== false) this.startWatcher(real); return have.project; }
    const flying = this.#registering.get(key); if (flying) return flying;
    const run = this.registerNew({ ...space, root: real }, projectId, opt.watch !== false, opt.seedRoot === true, opt.chosen === true).finally(() => { if (this.#registering.get(key) === run) this.#registering.delete(key); });
    this.#registering.set(key, run);
    return run;
  }
  private async registerNew(space: SyncSpace, projectId: string, watch: boolean, seedRoot = false, chosen = false): Promise<MeshProject> {
    const files = this.#files; const link = this.mesh.link;
    if (!files || !link) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    // WHY: a project removed here, or stopped by its id, is shared again only when a person on this device asks for it. A stop by NAME is left to the lists (a renamed folder is switched on again); another
    // device's request is refused for any stop before it gets here (unsharedOfChat)
    const stop = await this.readStop(projectId);
    if (!chosen && (stop?.removed || (await this.stoppedById(projectId)))) throw new Error('project-stopped-here');
    // WHY first of all: the older sync keeps its history in the same hidden place; a folder it manages (or one inside or above such a folder) is never shared by both
    if (await this.oldSyncClaims(space.root)) throw new Error('This folder is already kept in sync by the older sync; project files cannot share it as well.');
    // WHY the identity checked again here: the folder was looked at a moment ago (the sharing check); a folder replaced by a link or by another folder since must not be registered
    // WHY a person's own choice forgets the earlier look: they mean the folder that is there now (deleted and copied back, it is a new one)
    if (chosen) this.#verified.delete(this.foldKey(space.root));
    await this.assertSameFolder(space.root);
    // WHY (M1): a mark that names ANOTHER project is never written over and never shared under this id; it is refused here by name rather than failing every later round
    { const m = await readMeshMarkerId(space.root); if (m && m !== projectId) throw new Error('duplicate-of-shared-project'); }
    // WHY first: the project may be a git repository of its own; this app's hidden folder must not show up as new files in it
    await ensureYoucodedExcluded(space.root, (n) => this.mesh.o.log('files', { note: n.slice(0, 80) }));
    // WHY before anything is shared, and a failure stops it: nothing may sync on a device without being on its project list
    if (!INTERNAL_PROJECT_IDS.has(projectId)) {
      const undo = await this.mesh.o.listProject?.(space.root); if (undo) this.#unlist.set(this.foldKey(space.root), undo);
      setMeshStopped(space.root, false);
      await this.showProjectName(projectId, space.root);
    }
    // (before the folder is marked as the Mesh's: after a stop or a switch of set nothing would take the mark off again)
    if (this.#closed || this.#files !== files) throw new Error('project files restarted while this folder was being shared');
    this.#sharedFolders.add(space.root); setMeshRoot(space.root, true);
    const p = files.register(space, { projectId, extra: { run: async () => runOf((await this.mesh.settingsOf(stopKey(projectId))).onAgain), notes: () => this.settleProjectNotes(projectId, space.root), onAttention: () => { this.#tellAttention(); this.lookAtProjects(); }, peerHas: async (d) => this.#otherProjects?.anyHas(projectId, [d]) ?? true, oldSyncTwoWay: async () => (await (this.mesh.o.oldSyncTwoWay?.() ?? true)), ...(seedRoot ? { seedRoot: true } : {}) } });
    link.follow(`project:${projectId}`);
    try {
      const had = await fs.promises.access(path.join(space.root, '.youcoded', 'sync.git')).then(() => true, () => false /* benign: no history yet */);
      await p.init();
      // WHY: a first pairing restarts project files while this may still be starting. Remembered, it looked shared but belonged to the closed connection, and the folder never synced until the app was restarted
      if (this.#files !== files) throw new Error('project files restarted while this folder was being shared');
      // WHY remembered by folder: the answering side finds a chat's project from the folder the chat records (fetch.ts HolderPort)
      this.#sharedProjects.set(path.resolve(space.root), { id: projectId, project: p, folder: path.resolve(space.root), name: path.basename(space.root) });
      if (this.#unsynced.delete(projectId)) this.#tellAttention();
      this.lookAtProjects();
      if (!INTERNAL_PROJECT_IDS.has(projectId)) this.mesh.clock.setTimeout(() => { if (!this.mesh.stopped) this.mesh.chatOwner.nameChatProjectsSoon(); }, 2_000);   // after the list names it (keep)
      // WHY asked for here: following a group reads nothing by itself. A connection reads what it follows then, so a project registered after it left the change stored while this computer was closed at the server until some other message arrived.
      // (not for a folder with no history yet: after a Stop, what is still at the server belongs to the sharing that was stopped)
      if (had) void link.sync(`project:${projectId}`);
      await p.hello(); this.armAbsent();
      // (notes that arrived while this computer was closed, or before this folder was synced here)
      this.mesh.bg("take in Claude's notes about a project (taken at the next save)", this.settleProjectNotes(projectId, space.root));
      // WHY here: a round runs only when something starts it. Without this a local save waited for the OTHER device to send something first (the live test saw edits arrive minutes late, and only after a restart).
      // It also covers a restart and a freshly copied project: both come through here.
      if (watch) this.startWatcher(space.root);
      // WHY the screens are told: a window that last read the problems while the folder was gone would keep "Sync problem" until something else changed
      if (this.#absent.delete(projectId)) { this.#tellAttention(); this.lookAtProjects(); }   // wherever it is now, it is no longer missing
      if (stop) { await fs.promises.rm(this.stopRecord(projectId), { force: true }); if (stop.folder) setMeshStopped(stop.folder, false); }
    } catch (e) {
      // WHY undone: a project that failed to start must not stay half-registered (a later attempt would find it "shared" and a restart would take it up again)
      // (after a restart there is nothing of this attempt left to undo, and the folder may already be shared again)
      if (this.#files === files) await this.unshareFolder(space.root, space).catch((cause) => reportFailure({ what: 'undo a project sharing that failed to start', cause, where: 'mesh.service' }));
      throw e;
    }
    return p;
  }
  /** Re-setup of a registered project whose hidden history was lost (it is listed with the reason `history-gone`). Called only when the person asks (a button), never by itself: a folder with no
   *  mark cannot be told from a stranger's folder. Builds a new local history from the files that are there and joins the other devices with NO common base: files only here are added there, files only
   *  there arrive here, a file on both with different bytes is kept as both versions (the usual conflict names), identical files stay identical. Nothing is ever deleted or overwritten on any device
   *  (a file another device deleted while this one was gone, and that is still here, comes back there). Answers `{ok:true}` or `{ok:false, reason}`; reasons are a closed list:
   *  'unknown-project' (not registered), 'not-needed' (the history is fine), 'folder-not-here' (missing or unreadable at the registered place), 'folder-is-another-project' (a different project's mark is there),
   *  'not-running' (project files are off), 'failed'. */
  /** "Rename all" for the names another device cannot save: only what this project is saying now is renamed. */
  async renameForWindows(id: string, changes: readonly NameChange[]): Promise<RenameNamesResult> {
    const held = this.#listedProjects().find((h) => h.id === id);
    if (!held) throw new Error('rename-refused:not-running');
    const said = new Set(held.project.attentionNow().filter((a) => a.reason === 'windows-name' || a.reason === 'capitals-rename').map((a) => `${a.path}\0${a.to}`));
    const asked = changes.filter((c) => said.has(`${c.path}\0${c.to}`));
    const r = await renameNames(held.folder, asked);
    held.project.keepNow();
    return { renamed: r.renamed, left: [...r.left, ...changes.filter((c) => !asked.includes(c)).map((c) => c.path)] };
  }
  async resetupProject(id: string): Promise<{ ok: true }> {
    const r = await this.resetupResult(id);
    // WHY it throws: the screen layer turns any throw into its one general message; the closed reason is in the error text for the log only
    if (!r.ok) throw new Error(`resetup-refused:${r.reason}`);
    return { ok: true };
  }
  /** The one way two histories that share nothing are combined (set up again, and "same project"): register, then join with no common base. */
  private async joinExisting(id: string, folder: string): Promise<{ done(): Promise<boolean>; leave(): Promise<void> }> {
    // the mark is written by the project's own start (for THIS id only; a mark naming another project is refused there)
    // WHY the old running copy is dropped first: its picture of a lost history (caches, open files) must not be reused; the new start builds a fresh one from the files
    if (this.heldAt(await realOrResolved(folder))) await this.unshareFolder(folder);
    // WHY no watcher yet: the project must be told to join unrelated histories before any round can run and refuse a peer's tip as unrelated
    const p = await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id, { watch: false, chosen: true });
    await p.rejoinWithoutBase();
    // WHY asked now (live run 7: the join took minutes): say hello and ask each device for its history, so the exchange starts at once instead of at the next timer
    await p.hello(); await p.askPeersNow();
    this.startWatcher(folder);
    this.#projectWatchers.get(this.foldKey(path.resolve(folder)))?.nudge();
    return { done: () => p.hasJoined(), leave: () => this.unshareFolder(folder) };
  }
  private async resetupResult(id: string): Promise<ResetupResult> {
    const ids = this.#projectIds;
    if (!ids || !this.#files) return { ok: false, reason: 'not-running' };
    const folder = (await ids.all()).find(([i]) => i === id)?.[1] ?? [...this.#sharedProjects.values()].find((h) => h.id === id)?.folder;
    if (!folder) return { ok: false, reason: 'unknown-project' };
    const flying = this.#resetups.get(id); if (flying) return flying;
    const run = (async () => {
      const r = await this.lookAt(id, folder);
      if (r === 'missing' || r === 'unreadable') return { ok: false as const, reason: 'folder-not-here' as const };
      if (r === 'other') return { ok: false as const, reason: 'folder-is-another-project' as const };
      const running = r === 'ok' ? this.heldAt(await realOrResolved(folder))?.project : undefined;
      // WHY a healthy folder can still need this: its history and another device's share nothing, and the person has answered "same project"
      if (r === 'ok' && !(running && (await running.hasDiverged()))) return { ok: false as const, reason: 'not-needed' as const };
      try {
        await this.joinExisting(id, folder);
        this.#absent.delete(id); this.heldAt(await realOrResolved(folder))?.project.clearAttention('project-root-gone'); this.#tellAttention();
        return { ok: true as const };
      } catch (cause) {
        reportFailure({ what: 'set a project up again after its history was lost', cause, where: 'mesh.service', scope: id });
        return { ok: false as const, reason: 'failed' as const };
      }
    })().finally(() => { this.#resetups.delete(id); });
    this.#resetups.set(id, run);
    return run;
  }
  readonly #resetups = new Map<string, Promise<ResetupResult>>();
  readonly #attentionCbs = new Set<() => void>();
  #attentionQueued = false;
  /** Run `cb` whenever any project's list of things needing a person changes (an entry appears or clears, a project goes absent or comes back). Returns the way to stop. Calls are batched: many changes in one moment are one call. */
  onProjectAttention(cb: () => void): () => void { this.#attentionCbs.add(cb); return () => { this.#attentionCbs.delete(cb); }; }
  #tellAttention(): void {
    if (this.#attentionQueued || this.#attentionCbs.size === 0) return;
    this.#attentionQueued = true;
    queueMicrotask(() => { this.#attentionQueued = false; for (const cb of [...this.#attentionCbs]) { try { cb(); } catch (cause) { reportFailure({ what: 'tell a screen that the sync problems changed', cause, where: 'mesh.service' }); } } });
  }
  /** Removed files held in each registered project's holding place (files/held.ts), for "Restore deleted files". Projects whose folder is not here are left out. */
  async heldFiles(): Promise<Array<{ project: string; name: string; folder: string; files: import('./files/held').HeldFile[] }>> {
    const ids = this.#projectIds; if (!ids) return [];
    const known = new Map<string, string>(await ids.all()); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const { listHeld } = await import('./files/held'); const out = [];
    for (const [id, folder] of known) { const files = await listHeld(folder); if (files.length > 0) out.push({ project: id, name: path.basename(folder) || folder, folder, files }); }
    return out;
  }
  /** Put held files back (ids from `heldFiles`: `<project>|<file id>`). Never overwrites: see files/held.ts. */
  async restoreHeldFiles(ids: string[]): Promise<{ restored: Array<{ id: string; path: string; keptAs: string }>; failed: string[] }> {
    const projects = await this.#projectIds?.all(); const known = new Map<string, string>(projects ?? []); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const byProject = new Map<string, string[]>(); const failed: string[] = [];
    for (const id of ids) { const bar = id.indexOf('|'); const p = bar > 0 ? id.slice(0, bar) : ''; if (!known.has(p)) { failed.push(id); continue; } byProject.set(p, [...(byProject.get(p) ?? []), id.slice(bar + 1)]); }
    const { restoreHeld } = await import('./files/held'); const restored: Array<{ id: string; path: string; keptAs: string }> = [];
    for (const [p, list] of byProject) { const r = await restoreHeld(known.get(p) as string, list, { deviceName: this.mesh.o.deviceName }); for (const x of r.restored) restored.push({ ...x, id: `${p}|${x.id}` }); for (const f of r.failed) failed.push(`${p}|${f}`); }
    return { restored, failed };
  }
  /** For every registered project (running or absent): the chats that belong to it, from this device's list of chats. `chatIds` are the chats; `recorded` are the folder names the chats themselves carry (what ANOTHER device calls the project's folder),
   *  so a screen can tie a chat row from another device to the local project either way. Chats that were deleted are left out. */
  async projectChats(): Promise<Array<{ id: string; folder: string; chatIds: string[]; recorded: string[] }>> {
    const ids = this.#projectIds; if (!ids) return [];
    const known = new Map<string, string>(await ids.all()); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    const rows = (await this.mesh.chats()).filter((r) => !r.deleted && r.project);
    // WHY each distinct project string is looked up once (review S5): many chats share one project, and this runs on every attention change; every lookup touches the disk
    const keyOf = new Map<string, Promise<string>>();
    const keyFor = (project: string): Promise<string> => { let k = keyOf.get(project); if (!k) { k = (async () => this.foldKey(path.resolve(await realOrResolved(await ids.resolve(project)).catch(() => path.resolve(project) /* benign: an unresolvable name is compared as written */)))) (); keyOf.set(project, k); } return k; };
    const resolved = await Promise.all(rows.map(async (r) => ({ r, key: await keyFor(r.project!) })));
    const out: Array<{ id: string; folder: string; chatIds: string[]; recorded: string[] }> = [];
    for (const [id, folder] of known) {
      const key = this.foldKey(path.resolve(await realOrResolved(folder).catch(() => path.resolve(folder) /* benign: an absent folder is compared as registered */)));
      const mine = resolved.filter((x) => x.key === key || x.key.startsWith(key + path.sep)).map((x) => x.r);
      out.push({ id, folder, chatIds: mine.map((r) => r.chatId), recorded: [...new Set(mine.map((r) => r.project!))] });
    }
    return out;
  }
  /** What needs a person, for EVERY registered project, running or absent (folder renamed away, history lost ...). Reason codes are a closed list: file-over-limit, project-root-gone:<missing|unreadable|empty|other|history-gone>,
   *  update-never-arrived (with `device`, not `path`), transfer-stopped, large-deletion, file-kept-changing, trash-failed, history-rebuilt. Memory only; a restart starts empty and the next look refills what still applies. */
  async projectAttention(): Promise<Array<{ id: string; folder: string; attention: Array<{ reason: string; path?: string; device?: string; to?: string; at: number }> }>> {
    const ids = this.#projectIds; if (!ids) return [];
    // WHY the running ones too: a project registered by a path that does not record an id (a test, an old start) is still a registered project
    const known = new Map<string, string>(await ids.all().catch(() => [] as Array<[string, string]>) /* benign: reported at start; the projects it named are in #unsynced */); for (const h of this.#listedProjects()) if (!known.has(h.id)) known.set(h.id, h.folder);
    for (const [id, folder] of this.#unsynced) if (!known.has(id)) known.set(id, folder);
    const out: Array<{ id: string; folder: string; attention: Array<{ reason: string; path?: string; device?: string; to?: string; at: number }> }> = [];
    for (const [id, folder] of known) {
      const list = new Map<string, { reason: string; path?: string; device?: string; to?: string; at: number }>();
      const running = this.#listedProjects().find((h) => h.id === id);
      if (running) for (const a of running.project.attentionNow()) list.set(`${a.reason}|${a.path ?? a.device ?? ''}`, a);
      // WHY only while it is not running: a hand copy of its folder is refused under the same id, and the original is fine
      if (this.#unsynced.has(id) && !running) list.set('not-started|', { reason: 'not-started', at: this.mesh.now() });   // the screens' general sentence
      const a = this.#absent.get(id);
      if (a) list.set(`project-root-gone:${a.told}|`, { reason: `project-root-gone:${a.told}`, at: a.at ?? this.mesh.now() });
      out.push({ id, folder: running?.folder ?? folder, attention: [...list.values()] });
    }
    return out;
  }
  /** Undo `registerProject` completely for one folder: no longer registered, no longer followed, not in the shared lists. (The hidden history already written stays: it is the person's files' record and is reused on a new try.) */
  async unshareFolder(folder: string, space?: SyncSpace): Promise<void> {
    const real = await realOrResolved(folder);
    const held = this.heldAt(real);
    held?.project.endSave();
    this.#sharedProjects.delete(held?.folder ?? path.resolve(real));
    this.#sharedFolders.delete(real); this.#sharedFolders.delete(folder); setMeshRoot(real, false);
    const w = this.#projectWatchers.get(this.foldKey(real)); this.#projectWatchers.delete(this.foldKey(real)); await w?.stop();
    const sp: SyncSpace | undefined = space ?? (held ? { id: `project:${held.id}`, kind: 'project', root: held.folder } : undefined);
    // WHY the gathering of packs is waited for before the project is let go (review): it rewrites the history's own store, and what follows may delete the hidden folder
    await held?.project.storeIdle();
    if (sp) { this.#files?.unregister(sp); await this.mesh.link?.unfollow(sp.id); }
    // WHY last (nothing new is queued now), and bounded: a hung drive must not hold a person's Stop for ever
    if (held) await this.within(held.project.idle(), 60_000, undefined);
    this.lookAtProjects();
  }
  /** Start the folder watcher of a shared folder (once). */
  private startWatcher(folder: string): void {
    const real = path.resolve(folder); const held = this.heldAt(real); const key = this.foldKey(held?.folder ?? real);
    if (this.#closed || !held || this.#projectWatchers.has(key)) return;
    // WHY the app's folders are not watched in the Personal share: chats are written there all the time and none of it travels
    if (held.id === PERSONAL_FILES_ID) for (const d of UNWATCHED_PERSONAL) held.project.unwatched.add(d);
    const w = ProjectWatcher.start({ ignoredDirs: held.project.unwatched, root: held.folder, pump: () => held.project.pump(), failingChanged: () => this.onFailingSaves?.(), rootGone: (why) => { void (why === 'empty' ? this.noteAbsent(held.id, held.folder, why) : this.lookAt(held.id, held.folder).then((r) => this.noteAbsent(held.id, held.folder, r === 'ok' ? why : r))); }, log: (n) => this.mesh.o.log('files', { note: n.slice(0, 80) }), ...this.mesh.o.projectWatch });
    // WHY: files still being written are kept out of the next commit (a half-written file must never be sent as the final one)
    held.project.setUnsettled(() => w.unsettled());
    this.#projectWatchers.set(key, w);
  }
  /** Set by the app: told when a project starts or stops failing to save. */
  onFailingSaves: (() => void) | null = null;
  /** Shared project folders whose saves keep failing here. */
  failingProjects(): Array<{ folder: string; why: string }> {
    // WHY not a gone folder's: the missing-folder page says that, never "Sync problem"
    const gone = new Set([...this.#absent.values()].map((a) => path.resolve(a.folder)));
    const failing = [...this.#projectWatchers.values()].filter((w) => w.keepsFailing && !gone.has(w.root)).map((w) => ({ folder: w.root, why: w.why }));
    const stuck = [...this.#sharedProjects.values()].filter((h) => h.project.notGettingAcross && !gone.has(h.folder) && !failing.some((f) => f.folder === h.folder)).map((h) => ({ folder: h.folder, why: 'another device keeps refusing this project\'s changes' }));
    return [...failing, ...stuck];
  }
  /** Tell the screens to read the project chips again when what they say has changed (shared, stopped or waiting). No event says so otherwise: not a device going off, nor a project taken up after a restart. */
  lookAtProjects(): void {
    if (!this.onFailingSaves) return;   // nobody to tell yet: the first call after there is tells them
    const now = JSON.stringify([[...this.#sharedProjects.keys()].sort(), [...meshStoppedPaths()].sort(), this.mesh.deviceOwner.noOtherDevice(), this.waitingProjects(), this.stillMissingProjects(), this.notSyncingProjects(), this.failingProjects().map((f) => f.folder), [...this.#absent.values()].map((a) => [a.folder, a.told])]);
    if (now !== this.#shown) { this.#shown = now; this.onFailingSaves(); }
  }
  #shown = '';
  /** Projects whose join is up to a device that is off (no question while it is: nothing could answer it). */
  waitingProjects(): Array<{ folder: string; device: string }> {
    const who = this.mesh.whoIsOn();
    if (who === 'starting') return [];
    const knows = who === 'known';
    // WHY an empty name: with no answer about who is on, or with that device on the same wifi, nothing may call it off. The screens then say only "Waiting".
    const named = (d: string): string => (!knows || this.mesh.direct?.peerIds().includes(d) ? '' : this.mesh.roster.activeDevices().find((x) => toHex(x.deviceId) === d)?.name ?? 'another device');
    // WHY a large file too: the project's chip must not read "Synced" while one of its files is known to be missing here
    const missing = (id: string): boolean => !!this.#files?.large.rows(id).some((r) => r.state !== 'not-here');
    const only = this.mesh.roster.activeDevices().filter((d) => !d.deviceId.equals(this.mesh.id.deviceId));
    const on = only.length === 1 ? this.mesh.deviceOwner.onNow() : null;
    const holder = only.length === 1 && on && !on.includes(toHex(only[0].deviceId)) ? only[0].name : '';   // only one it can be, and it is off
    // WHY no name for a device that is on: the sentence under the name says it is off
    return [...this.#sharedProjects.values()].flatMap((h) => {
      const off = h.project.waitingForOff()[0] ?? h.project.behindOff();
      const joining = off ? [{ folder: h.folder, device: named(off) }] : h.project.behind.length ? [{ folder: h.folder, device: '' }] : [];
      return joining.length || !(missing(h.id) || h.project.anyLocked || h.project.cantHave.length) ? joining : [{ folder: h.folder, device: holder }];
    });
  }
  /** Projects that read "Synced" although a device that is off has yet to get the latest (it is held for it). */
  stillMissingProjects(): Array<{ folder: string; devices: string[] }> {
    if (this.mesh.whoIsOn() !== 'known') return [];   // nothing may call a device off
    const names = new Map(this.mesh.roster.activeDevices().map((d) => [toHex(d.deviceId), d.name]));
    return [...this.#sharedProjects.values()].flatMap((h) => {
      const devices = h.project.missingIt.flatMap((d) => (this.mesh.direct?.peerIds().includes(d) ? [] : names.get(d) ?? []));
      return devices.length ? [{ folder: h.folder, devices }] : [];
    });
  }
  /** Each project's files and folders here that are not syncing, with why. */
  notSyncingProjects(): Array<{ folder: string; files: LeftOut[] }> {
    return [...this.#sharedProjects.values()].flatMap((h) => (h.project.notSyncing.length ? [{ folder: h.folder, files: h.project.notSyncing }] : []));
  }
  async retryProject(folder: string): Promise<void> {
    // (a folder that is gone is the round's to say)
    await this.heldAt(path.resolve(folder))?.project.tryAgain().catch((cause) => reportFailure({ what: 'try a project again', cause, where: 'mesh.files' }));
    await this.#projectWatchers.get(this.foldKey(path.resolve(folder)))?.retryNow();
  }
  /** Is a folder watched for local saves right now? */
  isWatching(folder: string): boolean { return this.#projectWatchers.has(this.foldKey(path.resolve(folder))); }
  /** A round soon in every shared project (the relay connected again: a network came back or the computer woke). */
  nudgeProjectWatchers(): void { for (const w of this.#projectWatchers.values()) w.nudge(); if (this.#absent.size) void this.recheckAbsent().catch((cause) => reportFailure({ what: 'look again for a project folder that was not here', cause, where: 'mesh.files' })); }

  private async existingHidden(real: string): Promise<{ sync: boolean; files: boolean }> {
    const has = (n: string): Promise<boolean> => fs.promises.lstat(path.join(real, '.youcoded', n)).then(() => true, () => false /* benign: not there */);
    return { sync: await has('sync.git'), files: await has('mesh-files') };
  }
  /** Take out what a request made when it is undone: only mesh's own two parts, and only when the history did not exist before the request. Never anything else in `.youcoded` (comments, notes ...). */
  private async removeMadeByRequest(folder: string): Promise<void> {
    const real = await realOrResolved(folder); const k = this.foldKey(real);
    const before = this.#madeByRequest.get(k); this.#madeByRequest.delete(k);
    if (!before || before.sync) return;
    const dir = path.join(real, '.youcoded');
    for (const [name, existed] of [['sync.git', before.sync], ['mesh-files', before.files]] as const) {
      if (!existed) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch((cause) => reportFailure({ what: 'remove the hidden history of a project sharing that did not start', cause, where: 'mesh.service' }));
    }
    // the hidden folder itself only when nothing else is in it (a plain rmdir refuses otherwise)
    await fs.promises.rmdir(dir).catch(() => { /* benign: it holds other things (or is gone), so it stays */ });
  }
  /** Does the older sync claim this folder: equal to, inside or above a folder it manages, or a hidden history with an `origin` remote (its mark)? */
  private async oldSyncClaims(real: string): Promise<boolean> {
    // WHY first: only genuinely running two-way sync owns a folder (a fresh install lists every project folder but syncs none; after the switch the old engine is a push-only backup that writes no files)
    if (!(await (this.mesh.o.oldSyncTwoWay?.() ?? true))) return false;
    const k = this.foldKey(path.resolve(real)); const sep = path.sep;
    const within = (a: string, b: string): boolean => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
    for (const r of (await this.mesh.o.syncSpacesRoots?.()) ?? []) {
      const rk = this.foldKey(await realOrResolved(r).catch(() => path.resolve(r)));
      if (within(k, rk) || within(rk, k)) return true;
    }
    return hasOriginRemote(real);
  }
  private async assertSameFolder(root: string): Promise<void> {
    const st = await fs.promises.lstat(root).catch(() => null /* benign: gone means the check below refuses */);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error('the folder changed before it was shared');
    const was = this.#verified.get(this.foldKey(root));
    if (was && was.ino !== 0 && (was.dev !== st.dev || was.ino !== st.ino)) throw new Error('the folder was replaced before it was shared');
  }
  /** Share a folder of THIS device with the other devices: it keeps one project id for good (project-ids.ts) and is registered again at every start. Returns the project. */
  /** The id the folder's own mark names and what to do with it (M1): `{id}` = keep that id (not registered anywhere, here already, or its old folder is gone: moved); `{duplicate}` = another existing folder is registered under it with the same mark (a COPY of a shared folder, never shared under the same id); null = no id in the mark. */
  private async markedIdFor(real: string, ids: ProjectIds): Promise<{ id: string } | { duplicate: true } | null> {
    const id = await projectMark(real); if (!id) return null;
    const at = await ids.folderOf(id);
    if (!at || path.resolve(at) === path.resolve(real)) return { id };
    if ((await projectFolderIsHere(at)) && (await meshFolderIdentity(at, id)) === 'ok') return { duplicate: true };
    return { id };
  }
  /** The one listed folder that carries this project's mark (null: none, or more than one). */
  private async markedFolder(project: string): Promise<string | null> {
    const found = new Map<string, string>();   // keyed by the real folder: one folder listed under two spellings is one
    for (const f of this.mesh.o.listedFolders?.() ?? []) if (await readMeshMarkerId(f) === project) found.set(await realOrResolved(f), path.resolve(f));
    return found.size === 1 ? [...found.values()][0] : null;
  }
  /** Make the registry say `id` lives at `folder`: adopt when it is new, move when its old folder is gone. A shared old place is let go of (its hidden history stays). */
  private async claimId(ids: ProjectIds, id: string, folder: string): Promise<void> {
    const at = await ids.folderOf(id);
    if (at && path.resolve(at) !== path.resolve(folder)) {
      if ((await projectFolderIsHere(at)) && (await meshFolderIdentity(at, id)) === 'ok') throw new Error('duplicate-of-shared-project');
      if (this.heldAt(at)) await this.unshareFolder(at);
      await ids.move(id, folder);
      // WHY here, where every way of recognising a moved folder comes through: left on the list, the old place stays as a second project with its folder missing. Only for a folder that carries the mark.
      // (kept: a different folder now standing at the old place is the person's own, and a drive merely unplugged takes the parent along)
      if (!(await projectFolderIsHere(at)) && (await projectFolderIsHere(path.dirname(at))) && (await readMeshMarkerId(folder)) === id) {
        const nickname = this.mesh.o.projectNickname?.get(at);
        this.mesh.o.unlistProject?.(at);
        if (nickname && nickname !== path.basename(at)) this.mesh.o.projectNickname?.set(folder, nickname);
      }
      return;
    }
    // a stale id minted for this folder (never used) is dropped, so the folder has exactly one id: the mark's
    // WHY one write (`move`): forgetting and then adopting leaves the folder off the list if the app stops between the two
    await ids.move(id, folder);
  }
  /** Make what this device shares match what its screens list as synced (design 2.9). Nothing while the older two-way sync still runs, or before project files run. Safe to call at any time. */
  reconcileSyncedProjects(): Promise<void> {
    // WHY one at a time: two at once could read the list before a stop and clear the record of that stop after it
    const run = this.#reconciling.then(() => this.reconcileNow());
    this.#reconciling = run.catch(() => undefined); // benign: the caller gets the failure from `run`
    return run;
  }
  #reconciling: Promise<void> = Promise.resolve();
  /** Stop keeping a folder outside YouCoded Projects in step. `everywhere` (the Stop syncing button) records it under the project's shared id, so every device that has the project stops; Remove stops this device only.
   *  WHY not the name, as for YouCoded's own projects: an outside folder can share its name with one of those, and a stop by name is for good. */
  async stopFolder(folder: string, everywhere: boolean, tokens: string[] = []): Promise<boolean> {
    if (!this.#projectIds) return false;
    const real = await realOrResolved(folder);
    const id = (await this.#projectIds.lookup(real)) ?? this.heldAt(real)?.id;
    if (id === undefined || INTERNAL_PROJECT_IDS.has(id)) return false;
    if (everywhere && (tokens.length || !liveStops(await this.mesh.settingsOf(stopKey(id))).some((t) => !t.startsWith(UNDO)))) await this.mesh.setSetting(stopKey(id), 'stops', (tokens.length ? tokens : [randomBytes(8).toString('hex')]).join(' '));
    const run = this.#reconciling.then(() => this.stopHere(real, !everywhere));
    this.#reconciling = run.catch(() => undefined); // benign: the caller gets the failure from `run`
    await run;
    return true;
  }
  /** `seenThen`: the switch-ons known when the stop was decided. WHY: one that arrives while the stop is being carried out must still count as new, or the project is never taken up again. */
  private async stopHere(folder: string, removed = false, seenThen?: string[]): Promise<void> {
    // WHY first: everything below waits its turn behind a save under way, which can be minutes on a big project
    const running = this.heldAt(await realOrResolved(folder))?.project; running?.endSave();
    await this.carryOutStop(folder, removed, seenThen).catch((cause) => { running?.resumeSaving(); throw cause; });
  }
  private async carryOutStop(folder: string, removed: boolean, seenThen?: string[]): Promise<void> {
    // (offline it cannot be taken back; the run number keeps it from being read after a new start)
    if (!removed) await this.#sharedProjects.get(folder)?.project.dropStored().catch((cause) => reportFailure({ what: 'take back a change stored for a device that is off, at a stop', cause, where: 'mesh.service' }));
    const ids = this.#projectIds!;
    const real = await realOrResolved(folder);
    for (const [id, at] of this.#unsynced) if (path.resolve(at) === path.resolve(real)) { this.#unsynced.delete(id); this.#tellAttention(); }
    const id = (await ids.lookup(real)) ?? (await projectMark(real));
    const before = id === null ? null : await this.readStop(id);
    const first = id !== null && !before;
    // a stop for every device outranks an earlier Remove here
    if (first || (before?.removed && !removed)) { await fs.promises.mkdir(path.dirname(this.stopRecord(id!)), { recursive: true }); await writeFileDurable(this.stopRecord(id!), Buffer.from(JSON.stringify({ id, folder: real, removed, seen: seenThen ?? tokensOf((await this.mesh.settingsOf(stopKey(id!))).onAgain) }))); }
    // WHY forgotten as well as let go: a registered id is shared again at the next start
    if (this.heldAt(real) || (await ids.lookup(real))) { await this.unshareFolder(real); await ids.forget(real); }
    // WHY the history is set aside (never deleted) when a project is stopped: sync switched on again would otherwise save everything removed meanwhile as removals and send them.
    // With a new history the copies share nothing, so they are only combined after the person says "same project", and combining removes nothing.
    if (first) await this.setHistoryAside(real, id);
    // a removed folder added again is a plain, unsynced folder, not a "Sync stopped" one
    if (id !== null) setMeshStopped(real, (await this.readStop(id))?.removed !== true);
  }
  private async stoppedById(id: string): Promise<boolean> { return (await this.stopDecided(id)) !== null; }
  /** The switch-ons known for a stopped project; null when it is not stopped. */
  private async stopDecided(id: string): Promise<string[] | null> { const s = await this.mesh.settingsOf(stopKey(id)); return liveStops(s).length > 0 ? tokensOf(s.onAgain) : null; }
  private async dropStop(id: string, folder: string): Promise<void> {
    await fs.promises.rm(this.stopRecord(id), { force: true });
    setMeshStopped(await realOrResolved(folder), false);
  }
  /** The stops of a project this device has seen, under its shared id and, for one of YouCoded's own, its name; null when it is not stopped. */
  async stopsSeen(id: string, name?: string): Promise<StopsSeen | null> {
    const byName = name === undefined ? [] : liveStops(await this.mesh.settingsOf(projectKey(name)));
    const seen = [...new Set([...liveStops(await this.mesh.settingsOf(stopKey(id))), ...byName])];
    const note = await this.readStop(id);
    return seen.length === 0 && !(note && !note.removed) ? null : { seen, byName: byName.length > 0 };
  }
  /**
   * A person's "sync it again" (only ever a press): lifts the stops in `at`, those seen at the press. A stop not among them stays, and wins. Every device that had stopped takes the
   * project up again at its next look (`reconcileNow`). False: it was not stopped.
   */
  async switchOnAgain(id: string, name?: string, at?: StopsSeen | null): Promise<boolean> {
    at ??= await this.stopsSeen(id, name);
    if (!at) return false;
    // WHY the run number rides in the same record as the lift: a device cannot hear of the new start without it
    const run = runOf((await this.mesh.settingsOf(stopKey(id))).onAgain) + 1;
    const lift = [...(at.seen.length ? at.seen : [randomBytes(8).toString('hex')]).filter((t) => !t.startsWith(RUN)), `${RUN}${run}`].join(' ');
    await this.mesh.setSetting(stopKey(id), 'onAgain', lift);
    if (name !== undefined && at.byName) await this.mesh.setSetting(projectKey(name), 'onAgain', lift);
    await this.mesh.setSetting(this.keepingKey(id), 'keeping', lift);
    return true;
  }
  private keepingKey(id: string, device = this.mesh.status().deviceId): string { return `${stopKey(id)}:${device}`; }
  /** The stops other devices have switched off and not taken back. */
  private async keptByOthers(id: string): Promise<string[]> {
    const self = this.mesh.status().deviceId;
    const others = this.mesh.roster.activeDevices().map((d) => toHex(d.deviceId)).filter((h) => h !== self);
    return (await Promise.all(others.map(async (h) => tokensOf((await this.mesh.settingsOf(this.keepingKey(id, h))).keeping)))).flat();
  }
  /** A press made after another device's already lifted the stop: this one holds the same stops off, so that one taken back does not end both. */
  private async stopsKeptOn(id: string, name?: string): Promise<StopsSeen | null> {
    const seen = [...new Set(await this.keptByOthers(id))];
    if (seen.length === 0) return null;
    const byName = name !== undefined && tokensOf((await this.mesh.settingsOf(projectKey(name))).onAgain).some((t) => seen.includes(t));
    return { seen, byName };
  }
  /** A "sync it again" that came to nothing: a new stop, under the name too when the name was stopped. Not while another device still holds the same stops off: the last to give up stops it. */
  private async stopAgain(id: string, name?: string): Promise<void> {
    const mine = tokensOf((await this.mesh.settingsOf(this.keepingKey(id))).keeping);
    await this.mesh.setSetting(this.keepingKey(id), 'keeping', '');
    if ((await this.keptByOthers(id)).some((t) => mine.includes(t))) return;
    const token = UNDO + randomBytes(8).toString('hex');
    await this.mesh.setSetting(stopKey(id), 'stops', token);
    if (name !== undefined) await this.mesh.setSetting(projectKey(name), 'stops', token);
  }
  /** The stopped project in this folder, or null. */
  async stoppedProjectAt(folder: string): Promise<string | null> {
    const id = (await projectMark(folder)) ?? (await this.#projectIds?.lookup(await realOrResolved(folder))) ?? null;
    if (id === null) return null;
    const note = await this.readStop(id);
    if (note?.removed) return null;
    const name = projectNameOf(folder);
    return note || (await this.stoppedById(id)) || (name !== undefined && liveStops(await this.mesh.settingsOf(projectKey(name))).length > 0) ? id : null;
  }
  /** Enable sync pressed on the stopped project in this folder. False: it was not stopped. */
  async syncAgain(folder: string): Promise<boolean> {
    const id = await this.stoppedProjectAt(folder); if (id === null) return false;
    const name = projectNameOf(folder); const at = await this.stopsSeen(id, name);
    await this.switchOnAgain(id, name, at);
    // WHY the note goes last: a quit in between leaves it, and the next look takes the project up (`takeUpAgain`)
    try { await this.shareFolder(folder, { chosen: true }); }
    catch (cause) { if (at) await this.stopAgain(id, at.byName ? name : undefined); throw cause; }
    await this.dropStop(id, folder);
    return true;
  }
  /** One empty file per project the person stopped syncing, named by project id. WHY by id: the "stopped" record names a folder, and the folder can be renamed. */
  /** Was the project in this folder removed from this device? Its hidden mark is still there, but the person may add it and switch sync on again. */
  async removedProjectAt(folder: string): Promise<boolean> {
    const id = await readMeshMarkerId(folder);
    return id !== null && (await this.readStop(id))?.removed === true;
  }
  private readStop(id: string): Promise<{ folder: string; removed: boolean; seen?: string[] } | null> {
    return fs.promises.readFile(this.stopRecord(id), 'utf8').then(
      (t) => { try { const j = JSON.parse(t) as { folder?: unknown; removed?: unknown }; return { folder: typeof j.folder === 'string' ? j.folder : '', removed: j.removed === true }; } catch { return { folder: '', removed: true }; /* benign: a note that cannot be read is taken as the stronger one (Remove): only a person shares the project again */ } },
      // WHY not thrown: one note that cannot be opened must not keep every other project from starting
      (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : { folder: '', removed: true }));
  }
  private stopRecord(id: string): string { return path.join(this.mesh.dir, 'files', 'stopped', projectFileName(id)); }
  private async setHistoryAside(folder: string, id: string): Promise<void> {
    if ((await meshFolderIdentity(folder, id)) !== 'ok' || (await hasOriginRemote(folder))) return;   // only the Mesh's own history
    if (!(await assertOwnHiddenFolder(folder).then(() => true, () => false /* benign: nothing is touched; sharing it again is refused with the reason */))) return;
    // the history, the copy it is sent through and the notes that point into them go together; only the mark stays, so the project keeps its id
    const hidden = path.join(folder, '.youcoded'); const aside = path.join(hidden, `sync-stopped-${this.mesh.now()}`);
    const mark = await fs.promises.readFile(path.join(hidden, 'mesh-files', 'owner'));
    await fs.promises.mkdir(aside);
    // WHY removed and not set aside: these are updates on their way, not history, and nothing would ever remove them in there
    for (const name of ['in', 'out', 'parked']) await fs.promises.rm(path.join(hidden, 'mesh-files', name), { recursive: true, force: true });
    for (const name of ['sync.git', 'mesh-files']) await fs.promises.rename(path.join(hidden, name), path.join(aside, name)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    await fs.promises.mkdir(path.join(hidden, 'mesh-files'));
    await writeFileDurable(path.join(hidden, 'mesh-files', 'owner'), mark);
  }
  /** A project whose own record cannot be read says so, until it can. */
  readonly #damaged = new Map<string, string>();
  private async markDamaged(folders: string[]): Promise<void> {
    const now = new Map<string, string>();
    for (const folder of folders) { const id = await readMeshMarkerId(folder); if (id) now.set(id, await realOrResolved(folder)); }
    for (const [id, folder] of this.#damaged) if (!now.has(id)) { this.#damaged.delete(id); this.#unsynced.delete(id); this.heldAt(folder)?.project.clearAttention('record-damaged'); this.#tellAttention(); }
    for (const [id, folder] of now) {
      const held = this.heldAt(folder);
      if (held) held.project.noteAttention('record-damaged');
      else if (!this.#unsynced.has(id)) { this.#unsynced.set(id, folder); this.#tellAttention(); }
      this.#damaged.set(id, folder);
    }
  }
  private async reconcileNow(): Promise<void> {
    if (!this.#files || !this.#projectIds || !this.mesh.o.syncedProjects || (await (this.mesh.o.oldSyncTwoWay?.() ?? true))) return;
    const { on, off, all = [], unsure, damaged = [] } = await this.mesh.o.syncedProjects();
    // WHY not while a "stopped" record cannot be read: a stopped project must never come back by itself
    if (!unsure) await this.restoreUnlisted(this.#projectIds, [...on, ...all], off);
    await this.takeUpAgain(off);
    // the record names its folder, so a stop goes on showing after a restart
    const records = path.dirname(this.stopRecord('x'));
    for (const n of await fs.promises.readdir(records).catch(() => [] as string[]) /* benign: nothing was ever stopped */) {
      const at = await fs.promises.readFile(path.join(records, n), 'utf8').then((t) => { const j = JSON.parse(t) as { folder: string; removed?: boolean }; return j.removed ? '' : j.folder; }).catch(() => '' /* benign: just removed, or unreadable (nothing to show) */);
      if (at && !this.heldAt(at)) setMeshStopped(at, true);
    }
    // WHY `off` holds only folders whose record says the person pressed Stop syncing (or Remove): nothing else may take a project off the list
    const stopped: Array<[string, string[]?]> = off.map((f) => [f]);
    for (const [id, at] of await this.#projectIds.all()) { const seen = INTERNAL_PROJECT_IDS.has(id) ? null : await this.stopDecided(id); if (seen) stopped.push([at, seen]); }
    for (const [folder, seen] of stopped) await this.stopHere(folder, false, seen);
    await this.followMoved(this.#projectIds);
    await this.markDamaged(damaged);
    this.lookAtProjects();
    for (const folder of on) {
      if (this.heldAt(await realOrResolved(folder)) || !(await projectFolderIsHere(folder))) continue;
      // WHY: while a "stopped" record cannot be read, nothing starts that was not already syncing (a project this device syncs is still on its own list; a stopped one is not)
      if (unsure && !(await this.#projectIds.lookup(await realOrResolved(folder)))) continue;
      // WHY: a stopped project moved by hand to a listed place would be set aside and shared again at every look
      const marked = await readMeshMarkerId(folder);
      // WHY the note counts wherever the folder is now: renaming a stopped project by hand must not switch it on again. Only a person's Enable sync does (`takeUpAgain`)
      const stop = marked ? await this.readStop(marked) : null;
      if (stop?.removed) continue;
      if (stop || (marked && (await this.stoppedById(marked)))) { setMeshStopped(await realOrResolved(folder), true); continue; }
      // one project that cannot be shared must not keep the others out
      await this.shareFolder(folder).catch(async (cause) => {
        const id = await readMeshMarkerId(folder); if (id) { this.#unsynced.set(id, folder); this.#tellAttention(); }
        reportFailure({ what: 'keep a synced project in step with the other devices (the next start tries again)', cause, where: 'mesh.service' });
      });
    }
  }
  /** Projects this device stopped that the person has since switched on again (on any device): shared again from here. Its old history stays set aside, so copies that changed meanwhile are asked about, never merged by themselves. */
  private async takeUpAgain(off: string[]): Promise<void> {
    const records = path.dirname(this.stopRecord('x'));
    for (const n of await fs.promises.readdir(records).catch(() => [] as string[] /* benign: nothing was ever stopped */)) {
      const note = await fs.promises.readFile(path.join(records, n), 'utf8').then((t) => JSON.parse(t) as { id?: string; folder: string; removed?: boolean; seen?: string[] }).catch(() => null /* benign: unreadable stays stopped */);
      const id = note && !note.removed ? note.id ?? (await readMeshMarkerId(note.folder)) : null;
      if (!note || !id || off.some((f) => path.resolve(f) === path.resolve(note.folder))) continue;
      const s = await this.mesh.settingsOf(stopKey(id));
      if (liveStops(s).length > 0 || !tokensOf(s.onAgain).some((t) => !(note.seen ?? []).includes(t))) continue;
      const folder = (await readMeshMarkerId(note.folder)) === id ? note.folder : await this.markedFolder(id);
      if (!folder) continue;
      try { await this.shareFolder(folder); await this.dropStop(id, note.folder); }
      catch (cause) { reportFailure({ what: 'sync a project again after it was switched back on (the next start tries again)', cause, where: 'mesh.service' }); }
    }
  }
  /** WHERE IS THIS PROJECT NOW: the one answer for the start, the once-a-minute look and the list check. The record; when that folder is gone, the one listed folder
   *  carrying the project's own mark (never a folder picked by name, never another project's). null: not recorded. */
  private async folderNow(ids: ProjectIds, id: string): Promise<string | null> {
    const at = await ids.folderOf(id);
    // WHY the old parent must be here: a drive that is merely unplugged takes it along, and a second copy must not take the project over
    if (!at || INTERNAL_PROJECT_IDS.has(id) || (await projectFolderIsHere(at)) || !(await projectFolderIsHere(path.dirname(at))) || (await this.readStop(id))) return at;
    return (await this.markedFolder(id)) ?? at;
  }
  /** A synced folder the person moved by hand, still on the list, goes on syncing from where it is now. */
  private async followMoved(ids: ProjectIds): Promise<void> {
    for (const [id, at] of await ids.all()) {
      const now = await this.folderNow(ids, id);
      if (now && now !== at) await this.shareFolder(now).catch((cause) => reportFailure({ what: 'keep a moved project folder in step with the other devices', cause, where: 'mesh.service' }));
    }
  }
  /** A project this device has synced (its save counter is in the app's own state) that the list no longer names is taken up again from the mark in its folder. An ordinary restart of its history: both sides' changes merge. */
  private async restoreUnlisted(ids: ProjectIds, folders: string[], stopped: string[]): Promise<void> {
    const file = projectFileName;
    const listed = new Set((await ids.all().catch(() => [] as Array<[string, string]>) /* benign: reported at start; adopting below then fails and marks them */).map(([id]) => file(id)));
    const names = (d: string): Promise<string[]> => fs.promises.readdir(path.join(this.mesh.dir, 'files', d)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
    const stoppedIds = new Set(await names('stopped'));
    const lost = new Set((await names('seen')).filter((n) => !listed.has(n) && !stoppedIds.has(n) && !INTERNAL_PROJECT_IDS.has(n)));
    if (lost.size === 0) return;
    const chats = await this.mesh.chats().catch(() => [] /* benign: the project folders are still looked at */);
    const recorded = await Promise.all(chats.flatMap((c) => (c.project && !c.deleted ? [ids.resolve(c.project).catch(() => c.project!)] : [])));
    const off = new Set(await Promise.all(stopped.map(async (f) => this.foldKey(await realOrResolved(f)))));
    const found = new Map<string, Set<string>>();
    for (const folder of new Set([...folders, ...recorded])) {
      const real = await realOrResolved(folder); if (off.has(this.foldKey(real))) continue;
      const id = await readMeshMarkerId(real);
      if (!id || !lost.has(file(id)) || (await meshFolderIdentity(real, id)) !== 'ok') continue;
      found.set(id, (found.get(id) ?? new Set()).add(real));
    }
    for (const [id, at] of found) {
      const [folder] = at;
      try {
        // two folders carry the same mark (one was copied by hand): neither is taken on a guess
        if (at.size > 1) throw new Error('duplicate-of-shared-project');
        await ids.adopt(id, folder);
        await this.registerProject({ id: `project:${id}`, kind: 'project', root: folder }, id);
        this.mesh.o.log('files', { note: `project listed again ${id.slice(0, 8)}` });
      } catch (cause) {
        this.#unsynced.set(id, folder); this.#tellAttention();
        reportFailure({ what: 'take up a project again that was missing from the list of synced projects', cause, where: 'mesh.service', scope: id });
      }
    }
  }
  /** The id both devices give a project they synced through GitHub, or null (not one, or another folder here already has it). */
  private async githubIdFor(real: string, ids: ProjectIds): Promise<string | null> {
    if (await ids.lookup(real)) return null;   // it has its id for good
    const old = await olderGitHubHistory(real); if (!old) return null;
    const id = githubProjectId(old); const at = await ids.folderOf(id);
    if (at && path.resolve(at) !== path.resolve(real)) return null;
    // WHY: a folder copied by hand carries the original's history. The older sync named the repository after the folder, so where several synced folders
    // hold one history only the one the repository is named for is the project; a copy gets an id of its own.
    if (repositoryName(old.url) !== repoNameForSpace({ id: `project:${path.basename(real)}`, kind: 'project', root: '' })) {
      const { on, off, all = [] } = await this.mesh.o.syncedProjects?.() ?? { on: [], off: [] };
      for (const other of new Set([...on, ...off, ...all])) {
        const o = await realOrResolved(other); if (path.resolve(o) === path.resolve(real)) continue;
        const theirs = await olderGitHubHistory(o);
        if (theirs && githubProjectId(theirs) === id) return null;
      }
    }
    await ids.adopt(id, real);
    return id;
  }
  /** A person renamed a synced project that lies outside YouCoded Projects (those have their own record, by folder name): the name only, on every device. */
  async renameProject(folder: string, name: string): Promise<void> {
    const real = await realOrResolved(folder);
    for (const s of this.#sharedProjects.values()) {
      if (projectNameOf(s.folder) === undefined && (await realOrResolved(s.folder)) === real) await this.mesh.setSetting(stopKey(s.id), 'displayName', name);
    }
  }
  /** Show the name the person's devices agree on; where there is none yet, a name given here before the project synced becomes it. */
  private async showProjectName(id: string, folder: string): Promise<void> {
    const list = this.mesh.o.projectNickname; if (!list || projectNameOf(folder) !== undefined) return;
    const agreed = (await this.mesh.settingsOf(stopKey(id))).displayName; const here = list.get(folder);
    if (typeof agreed === 'string') { if (here !== agreed) list.set(folder, agreed); }
    else if (here && here !== path.basename(folder)) await this.mesh.setSetting(stopKey(id), 'displayName', here);
  }
  async shareFolder(folder: string, opt: { chosen?: boolean } = {}): Promise<MeshProject> {
    const ids = this.#projectIds; if (!ids) throw new Error('project files are not running (needs the replicator, project files not switched off, and a set)');
    const real = await realOrResolved(folder);
    const marked = await this.markedIdFor(real, ids);
    if (marked && 'duplicate' in marked) { this.mesh.o.log('files', { note: 'duplicate-of-shared-project' }); throw new Error('duplicate-of-shared-project'); }
    if (marked) await this.claimId(ids, marked.id, real);
    const id = marked ? marked.id : (await this.githubIdFor(real, ids)) ?? await ids.idFor(real);
    return this.registerProject({ id: `project:${id}`, kind: 'project', root: real }, id, opt);
  }
  /**
   * May this device share this folder because another device asked for the chat's project? Only the person's own project that THIS device itself worked in (design: nothing is shared on another device's
   * say-so alone). See share-guard.ts for the places that are never shared; the evidence and the other-projects list come from the chat records here.
   */
  async shareVerdict(folder: string, row: ChatRow, opts: { ownShared?: boolean } = {}): ReturnType<typeof checkShareable> {
    const ids = this.#projectIds;
    const rows = (await this.mesh.chats()).filter((r) => !r.deleted && r.project);
    // the REAL folders of the other chats this device ran itself (a folder that holds one of them is a place of many projects)
    const others: string[] = [];
    for (const r of rows) {
      if (r.chatId === row.chatId) continue;
      const rec = path.resolve(ids ? await ids.resolve(r.project!) : r.project!);
      const real = await realOrResolved(rec).catch(() => null /* benign: a chat folder that cannot be resolved is not counted as a project folder */);
      if (real && (await this.ranHere(r, rec, real))) others.push(real);
    }
    const verdict = await checkShareable({
      folder, home: this.mesh.o.homeFolder ?? null, appData: this.mesh.o.userData, shared: [...this.#sharedProjects.values()].map((h) => h.folder).filter((f) => !opts.ownShared || this.foldKey(f) !== this.foldKey(folder)), otherChatFolders: others,
      evidence: (real) => this.ranHere(row, folder, real),
      oldSyncOwns: async (real) => {
        if (await this.oldSyncClaims(real)) return true;
        // a hidden history that is not mesh's own (no mark of ours, not a folder this device shares or remembers): never taken over. A mark of ours means a history this mesh made earlier (a failed first try, a reset profile): it is adopted after the usual trust check.
        const hist = await fs.promises.lstat(path.join(real, '.youcoded', 'sync.git')).then(() => true, () => false /* benign: no history there */);
        if (!hist) return false;
        if (await hasMeshMarker(real)) return false;
        const k = this.foldKey(real);
        const mine = ids ? (await ids.all()).some(([, f]) => this.foldKey(f) === k) : false;
        return !mine && !this.heldAt(real);
      },
    });
    // WHY the folder's identity is kept: registering it checks it is still the same folder (not replaced by a link or another folder in between)
    if (verdict.ok) { const st = await fs.promises.lstat(verdict.real).catch(() => null /* benign: gone since the check; registering will refuse */); if (st) this.#verified.set(this.foldKey(verdict.real), { dev: st.dev, ino: st.ino }); }
    return verdict;
  }
  /**
   * Did THIS device itself run the chat in this folder? Two things must both be true: the chat has a part that THIS device wrote (a chat that only arrived by copying from another device has none: its parts
   * are all the other device's), and this device's own chat folder for that runtime holds a transcript folder for the working folder (the one the program makes where it runs). A row alone is never enough.
   */
  private async ranHere(row: ChatRow, recorded: string, real: string): Promise<boolean> {
    if (!row.versions.some((v) => v.mine)) return false;
    const root = (this.mesh.o.chatRoots ?? []).find((r) => r.runtime === row.runtime);
    if (!root) return false;
    for (const f of new Set([recorded, real, row.project ?? recorded])) {
      const dir = path.join(root.dir, defaultProjectFolder(row.runtime, f)!);
      if (!(await fs.promises.stat(dir).then((s) => s.isDirectory(), () => false /* benign: no transcript folder for it */))) continue;
      // WHY the folder the transcripts themselves name: two folders can share one transcript-folder name (`/a/b-c` and `/a/b/c`), and a name that came from another device's path must not vouch for a different real folder here
      const cwds = await transcriptCwds(dir);
      if (cwds.length === 0) { if (writtenByYouCoded(row.runtime)) return true; continue; }
      for (const c of cwds) if (path.resolve(c) === real || (await realOrResolved(c).catch(() => null /* benign: an unresolvable folder is not the folder */)) === real) return true;
    }
    return false;
  }
  /** The project object of a folder this device shares (to drive a round with `pump()`), or null. */
  sharedProject(folder: string): MeshProject | null { return this.heldAt(folder)?.project ?? null; }
  /** The folder on THIS device a chat's recorded folder means (the copy of a project goes to this device's own place for it, which can be another path). The recorded folder itself when nothing was copied. */
  // WHY the alias applies on every start of a chat here: after a copy to another path the chat still records the other device's path, and a start there would find no folder
  async localProjectFolder<T extends string | null>(recorded: T): Promise<T | string> {
    if (recorded && this.isNoFolder(recorded)) return ownNoFolder(this.mesh.o.userData);
    // (a phone's home is the app's private folder: there such a chat runs with no folder)
    if (recorded && this.isHomeFolder(recorded)) return this.mesh.o.platform === 'android' ? ownNoFolder(this.mesh.o.userData) : this.mesh.o.homeFolder ?? recorded;
    return this.#projectIds && recorded ? this.#projectIds.resolve(recorded) : recorded;
  }
  /** Is `recorded` a home folder, this computer's or one another device marked as its own? Never a project to ask about or copy. */
  isHomeFolder(recorded: string): boolean {
    const home = this.mesh.o.homeFolder;
    if (this.mesh.o.platform !== 'android' && home && pathKey(recorded) === pathKey(home)) return true;
    const refs = this.#projectRefs.of(recorded);
    // (a real home folder is never in a project, so a path that any project is also named for is not one)
    if (!refs.some((r) => r.id === HOME_PROJECT_ID && r.rel === '') || refs.some((r) => r.id !== HOME_PROJECT_ID)) return false;
    // WHY: another device's mark never turns a project kept here into the home folder, at this computer's path or the other one's
    if (this.#projectIds?.linked(recorded)) return false;
    const kept = [...(this.mesh.o.listedFolders?.() ?? []), ...this.#listedProjects().map((h) => h.folder)];
    return !kept.some((f) => (!home || pathKey(f) !== pathKey(home)) && placeInside(f, recorded) !== null);
  }
  /** Is `recorded` No folder, here or as the device that wrote it named it? Never a project to ask about or copy. */
  isNoFolder(recorded: string): boolean {
    return path.resolve(recorded) === path.join(this.mesh.o.userData, NO_FOLDER_DIR_NAME) || this.#projectRefs.of(recorded).some((r) => r.id === NO_FOLDER_PROJECT_ID);
  }
  /** Is the folder this chat's project lives in whole and on this device? (a copy still being made is NOT here) */
  // WHY removed counts as not here: a chat moved back must ask "Enable sync for this project?" instead of quietly using, or syncing, a folder the person took off this device
  async projectIsHereFor(recorded: string): Promise<boolean> {
    const local = await this.localProjectFolder(recorded);
    if (!(await projectFolderIsHere(local))) return false;
    const id = await readMeshMarkerId(local);
    return !(id && (await this.readStop(id))?.removed);
  }

  /** The projects the person's other devices keep in step that are not on this one. Turned on by the chat-copy calls, with `chatId`. */
  async otherProjects(): Promise<MeshOtherProject[]> {
    const rows = (await this.#otherProjects?.list()) ?? [];
    return this.#filesOffReason === 'cannot-run-programs' ? rows.map((r) => ({ ...r, filesNotHere: true as const })) : rows;
  }

  // ---- "copy this chat's project to this device" (engine only; the screens come later)
  /** What a copy of this chat's project would do, or why it cannot be done. Changes nothing. */
  async fetchProjectFacts(chat: string): Promise<{ ok: true; facts: FetchFacts } | { ok: false; failure: FetchFailure }> {
    const f = this.#fetcher; if (!f) return { ok: false, failure: { reason: 'off' } };
    if (!(await gitHere())) return { ok: false, failure: { reason: 'git-missing' } };
    return f.facts(chat);
  }
  /** Turn on sync for the chat's project on this device and fetch it first. Returns a job id now; progress, done and failed arrive through `onFetchEvent`. */
  async fetchProject(chat: string, answer?: 'combine' | 'apart', moving?: boolean): Promise<{ ok: true; job: string } | { ok: false; failure: FetchFailure }> {
    const f = this.#fetcher; if (!f) return { ok: false, failure: { reason: 'off' } };
    // WHY before anything: without Git a copy only fails later with no reason, leaving a project marked "Sync problem"
    if (!(await gitHere())) return { ok: false, failure: { reason: 'git-missing' } };
    return f.start(chat, answer, moving);
  }
  /** This device's side of a copy asked for by the device a chat is leaving: the same three calls its own screens make. */
  async copyStep(chat: string, step: CopyStep): Promise<string> {
    let out: RemoteCopy;
    if (step === 'facts') { const r = await this.fetchProjectFacts(chat); out = r.ok ? { ok: true, facts: r.facts } : r; }
    else if (step === 'stop') { const e = this.fetchActive().find((x) => x.chat === chat); if (e) this.cancelFetch(e.job); out = { ok: true }; }
    else if (step === 'status') {
      const e = this.fetchActive().find((x) => x.chat === chat) ?? this.#fetchEnded.get(chat);
      out = e ? { ok: true, event: e } : { ok: true };
    } else { this.#fetchEnded.delete(chat); // (asked only by a move popup's button, on the device the chat is leaving or one the person is at)
      const r = await this.fetchProject(chat, step === 'start' ? undefined : step, true); out = r.ok ? { ok: true, job: r.job } : r; }
    return JSON.stringify(out);
  }
  /** How each chat's last copy here ended (a finished one is no longer in `fetchActive`). */
  #fetchEnded = new Map<string, FetchEvent & { chat: string | null }>();
  cancelFetch(job: string): boolean { return this.#fetcher?.cancel(job) ?? false; }
  /** The copies going or waiting, each as its latest event; a copy waiting its turn after a restart is shown as waiting with its size. */
  fetchActive(): Array<FetchEvent & { chat: string | null }> {
    const out = [...this.#fetchLast.values()];
    for (const q of this.#fetcher?.queued() ?? []) if (!this.#fetchLast.has(q.job)) out.push({ type: 'progress', job: q.job, chat: q.chat, phase: 'waiting', bytesDone: 0, bytesTotal: q.bytes, holderName: null });
    return out;
  }
  onFetchEvent(cb: (e: FetchEvent & { chat: string | null }) => void): () => void { this.#fetchListeners.add(cb); return () => { this.#fetchListeners.delete(cb); }; }
  async onFrameFetch(f: LinkFrame): Promise<void> { await this.#fetchHolder?.onFrame(f); this.#fetchClient?.onFrame(f); }
  get files() { return this.#files; }
  get superProjects() { return this.#superProjects; }
  get projectRefs() { return this.#projectRefs; }

  constructor(readonly mesh: MeshService) {
  }
}
