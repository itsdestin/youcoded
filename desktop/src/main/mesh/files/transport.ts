// Mesh project files: the `SyncTransport` the sync engine talks to (design S8: "Project carrier <-> GitTransport"), and the router that
// hands verified frames to the right project. NOTHING here is switched on: no existing code constructs these classes. The service
// (mesh/service.ts, owned by the spine builder) starts them; see the "How the service starts this" block in index.ts.
//
// WHY a SyncTransport of its own and not a change to GitTransport: GitTransport keeps staging, guards, repair and the history listing
// exactly as today (it is composed inside MeshProject and its own push() is the snapshot step), and the part the design says must change
// (how history travels, how a clash is settled) is new code in this folder. Today's GitHub path is untouched, and old and new sync are
// never wired to the same project.
import type { SyncSpace, SyncTransport, PushResult, PullResult, SpaceVersion, RepairOutcome } from '../../sync-spaces/types';
import { MeshProject, type FilesEvent, type FilesLink, type ProjectOptions } from './project';
import { FILES_KINDS, KIND_CHUNK, KIND_HAVE, KIND_TIP, KIND_WANT, parseChunkBody, parseHaveBody, parseTipBody, parseWantBody } from './wire';
import { FrameReject } from '../link';
import { reportFailure } from '../../report-failure';

export interface RegisterOptions {
  projectId: string;
  /** Overrides for tests. */
  extra?: Partial<ProjectOptions>;
}

export interface FilesTransportOptions {
  deviceName: string;
  selfId: string;
  link: FilesLink;
  /** The other devices to send to (32-hex ids): the roster minus this device and removed ones. */
  peers: () => string[];
  /** Is this device connected to the relay right now? Project files are sent only to a connected device. Default: yes. */
  online?: (peer: string) => boolean;
  /** Link group for a project's frames. The service decides (design 6.3 hides ids behind an HMAC); the default is plain. */
  groupFor?: (projectId: string) => string;
  onEvent?: (e: FilesEvent) => void;
  log?: (m: string) => void;
  maxBundleBytes?: number;
  maxFileBytes?: number;
  foldsNames?: boolean;
  /** Run a round right after a frame is handled (the service wants this; a test that drives rounds by hand turns it off). Default true. */
  pumpOnFrame?: boolean;
  /** The clock the project uses for its own waits (the service passes its clock, a virtual one in the test world). Default: real time. */
  now?: () => number;
  /** Moves a file to the system trash (see MeshProject's `trash`). */
  trash?: (absPath: string) => Promise<void>;
}

export class MeshFilesTransport implements SyncTransport {
  private readonly projects = new Map<string, MeshProject>(); // by space id
  private readonly byProjectId = new Map<string, MeshProject>();
  constructor(private readonly o: FilesTransportOptions) {}

  /** Attach a synced folder to a project id. Call before init(). */
  register(space: SyncSpace, r: RegisterOptions): MeshProject {
    const p = new MeshProject({
      space, projectId: r.projectId, deviceName: this.o.deviceName, selfId: this.o.selfId, link: this.o.link,
      group: (this.o.groupFor ?? ((id: string) => `project:${id}`))(r.projectId), peers: this.o.peers, online: this.o.online,
      onEvent: this.o.onEvent, log: this.o.log, now: this.o.now, maxBundleBytes: this.o.maxBundleBytes, maxFileBytes: this.o.maxFileBytes, foldsNames: this.o.foldsNames, trash: this.o.trash,
      ...r.extra,
    });
    this.projects.set(space.id, p); this.byProjectId.set(r.projectId, p);
    return p;
  }
  unregister(space: SyncSpace): void { const p = this.projects.get(space.id); if (p) { this.byProjectId.delete(p.o.projectId); p.dropAcks(); } this.projects.delete(space.id); }
  project(space: SyncSpace): MeshProject {
    const p = this.projects.get(space.id);
    if (!p) throw new Error(`project ${space.id} is not set up for sharing between devices`);
    return p;
  }

  // ---- SyncTransport ----------------------------------------------------------------------------------------------------------
  init(space: SyncSpace): Promise<void> { return this.project(space).init(); }
  /** There is no GitHub remote to ask about; "has a remote" means the carrier is set up. */
  async hasRemote(space: SyncSpace): Promise<boolean> { return this.projects.has(space.id); }
  /** The mesh carrier has no remote address; the engine's GitHub provisioning must not run for these spaces (the service decides), and a call here is ignored. */
  async setRemote(): Promise<void> { /* intentionally nothing: see hasRemote */ }
  async push(space: SyncSpace): Promise<PushResult> { return MeshProject.toPushResult(await this.project(space).pump()); }
  pull(space: SyncSpace): Promise<PullResult> { return this.project(space).integrate(); }
  history(space: SyncSpace, limit?: number): Promise<SpaceVersion[]> { return this.project(space).inner.history(space, limit); }
  maybeGc(space: SyncSpace): Promise<void> { return this.project(space).inner.maybeGc(space); }
  gitDirSizeBytes(space: SyncSpace): Promise<number> { return this.project(space).inner.gitDirSizeBytes(space); }
  ignoredDirs(space: SyncSpace): Promise<string[] | null> { return this.project(space).inner.ignoredDirs(space); }
  async repair(space: SyncSpace): Promise<RepairOutcome | void> {
    return this.project(space).repair();
  }

  // ---- frames ------------------------------------------------------------------------------------------------------------------
  /** Is this frame kind ours? (the service routes by this). */
  static handles(kind: string): boolean { return FILES_KINDS.has(kind); }

  /** The link's onFrame handler for kinds `files.*`. `from` is the VERIFIED sender (the link authenticated and checked the signature).
   *  A body that does not parse is rejected by name; a project this device does not hold is counted and dropped (a device only
   *  downloads a project it turned sync on for). */
  async handleFrame(f: { header: { kind: string; from: Buffer }; body: unknown }): Promise<void> {
    const sender = f.header.from.toString('hex');
    // WHY a round after a piece or an answer is skipped unless a bundle was completed: a 100 MB update is about 430 pieces, and a whole round (snapshot, merge, send) after each one only queued work behind the transfer
    let round = true;
    if (f.header.kind === KIND_TIP) {
      const b = parseTipBody(f.body);
      const p = this.byProjectId.get(b.project);
      if (!p) { this.unknown++; return; }
      await p.onTip(sender, b);
    } else if (f.header.kind === KIND_CHUNK) {
      const b = parseChunkBody(f.body, this.o.maxBundleBytes);
      const p = this.byProjectId.get(b.project);
      if (!p) { this.unknown++; return; }
      round = await p.onChunk(sender, b);
    } else if (f.header.kind === KIND_WANT) {
      const b = parseWantBody(f.body);
      const p = this.byProjectId.get(b.project);
      if (!p) { this.unknown++; return; }
      p.onWant(sender, b);
    } else if (f.header.kind === KIND_HAVE) {
      const b = parseHaveBody(f.body, this.o.maxBundleBytes);
      const p = this.byProjectId.get(b.project);
      if (!p) { this.unknown++; return; }
      round = await p.onHave(sender, b);
    } else throw new FrameReject('unknown files frame');
    // a received message is a reason to run a round now (the caller may also debounce): import, merge, answer
    if (this.o.pumpOnFrame === false || !round) return;
    const p = this.byProjectId.get((f.body as { project?: string }).project ?? '');
    if (p) void p.pump().catch((cause) => reportFailure({ what: 'run a project-files round after a message', cause, where: 'mesh.files' }));
  }
  /** Say hello for every project (the service calls this when the relay connection is (re)made): a device that was away tells the others where it is, and what was left unsent to it goes now. */
  helloAll(): void { for (const p of this.projects.values()) void p.hello().catch((cause) => reportFailure({ what: 'tell the other devices where this project stands', cause, where: 'mesh.files' })); }
  unknown = 0;
}
