// Mesh project files: the set of projects this device shares, and the router that hands verified frames to the right one.
// The service (mesh/service.ts) registers each shared folder here; the folder watcher and arriving frames drive its rounds (project.ts `pump`).
// The older sync engine is never given these projects: old and new sync are never wired to the same folder.
import path from 'path';
import type { SyncSpace } from '../../sync-spaces/types';
import { MeshProject, type FilesEvent, type FilesLink, type ProjectOptions } from './project';
import { LargeTransfers } from './large-fetch';
import { within } from './missing-words';
import { FILES_KINDS, KIND_LARGE_GET, KIND_LARGE_PIECE, parseLargeGetBody, parseLargePieceBody, KIND_CHUNK, KIND_HAVE, KIND_TIP, KIND_WANT, parseChunkBody, parseHaveBody, parseTipBody, parseWantBody } from './wire';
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
  /** See ProjectOptions.mayKeep. */
  mayKeep?: () => boolean | Promise<boolean>;
  /** See ProjectOptions.holding. */
  holding?: () => Promise<{ server: boolean; superHosts: string[] }>;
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
  replaced?: (absPath: string) => Promise<void>;
  /** Large files are fetched by themselves (computers); false: only when asked for (phones). */
  autoLarge?: boolean;
  /** Files over this stay out of history and are fetched on their own (files/large.ts). Unset: off. */
  largeFileBytes?: number;
  /** See ProjectOptions.counterDir. */
  counterDir?: string;
}

export class MeshFilesTransport {
  private readonly projects = new Map<string, MeshProject>(); // by space id
  private readonly byProjectId = new Map<string, MeshProject>();
  /** Large files: fetching them and serving them (files/large-fetch.ts). */
  readonly large: LargeTransfers;
  constructor(private readonly o: FilesTransportOptions) {
    this.large = new LargeTransfers({
      link: o.link, auto: o.autoLarge !== false, project: (id) => this.byProjectId.get(id) ?? null,
      peers: () => o.peers().filter((p) => o.online?.(p) ?? true), group: (id) => (o.groupFor ?? ((x: string) => `project:${x}`))(id), log: o.log,
    });
  }

  /** Attach a synced folder to a project id. Call the project's init() next. */
  register(space: SyncSpace, r: RegisterOptions): MeshProject {
    const p = new MeshProject({
      space, projectId: r.projectId, deviceName: this.o.deviceName, selfId: this.o.selfId, link: this.o.link,
      group: (this.o.groupFor ?? ((id: string) => `project:${id}`))(r.projectId), peers: this.o.peers, online: this.o.online, mayKeep: this.o.mayKeep, holding: this.o.holding,
      onEvent: this.o.onEvent, log: this.o.log, now: this.o.now, onArriving: (id) => void this.large.refresh(id), fetchesLarge: this.o.autoLarge !== false, maxBundleBytes: this.o.maxBundleBytes, maxFileBytes: this.o.maxFileBytes, largeFileBytes: this.o.largeFileBytes, foldsNames: this.o.foldsNames, trash: this.o.trash, replaced: this.o.replaced, counterDir: this.o.counterDir,
      ...r.extra,
    });
    this.projects.set(space.id, p); this.byProjectId.set(r.projectId, p);
    return p;
  }
  /** The registered project that holds this path (its own folder included). */
  projectHolding(file: string): MeshProject | null { return [...this.projects.values()].find((p) => path.resolve(p.o.space.root) === path.resolve(file) || within(p.o.space.root, file) !== null) ?? null; }
  /** The registered project whose folder this is. */
  projectAt(folder: string): MeshProject | null { const at = path.resolve(folder); return [...this.projects.values()].find((p) => path.resolve(p.o.space.root) === at) ?? null; }
  /** The mesh stops: nothing of a project's is answered or sent again afterwards. */
  stop(): void { this.large.stop(); for (const p of this.projects.values()) { p.retired = true; p.dropAcks(); } }
  unregister(space: SyncSpace): void { const p = this.projects.get(space.id); if (p) { p.retired = true; this.byProjectId.delete(p.o.projectId); p.dropAcks(); this.large.drop(p.o.projectId); } this.projects.delete(space.id); }

  // ---- frames ------------------------------------------------------------------------------------------------------------------
  /** Is this frame kind ours? (the service routes by this). */
  static handles(kind: string): boolean { return FILES_KINDS.has(kind); }

  /** The link's onFrame handler for kinds `files.*`. `from` is the VERIFIED sender (the link authenticated and checked the signature).
   *  A body that does not parse is rejected by name; a project this device does not hold is counted and dropped (a device only
   *  downloads a project it turned sync on for). */
  async handleFrame(f: { seq?: number; header: { kind: string; from: Buffer }; body: unknown }): Promise<void> {
    // WHY thrown, so the link holds it and tries again: a STORED frame can be read before its project is registered after a start, and taking it here would have the server drop the only copy
    if (f.seq && !this.byProjectId.has((f.body as { project?: string }).project ?? '')) throw new Error('the project of a stored change is not registered yet');
    // WHY: what the server still holds from before a Stop must never be read after it
    if (f.seq) {
      const theirs = (f.body as { run?: number }).run ?? 0; const held = this.byProjectId.get((f.body as { project?: string }).project ?? '')!;
      const mine = (await held.o.run?.()) ?? 0;
      if (theirs < mine) return;
      // (kept, not dropped: this device has not heard of the new run yet, and will take the project up again when it does)
      if (theirs > mine) throw new Error('a stored change from a newer run of syncing than this device knows');
    }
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
    } else if (f.header.kind === KIND_LARGE_GET) {
      this.large.onGet(sender, parseLargeGetBody(f.body));
      return;
    } else if (f.header.kind === KIND_LARGE_PIECE) {
      this.large.onPiece(sender, parseLargePieceBody(f.body));
      return;
    } else throw new FrameReject('unknown files frame');
    // a received message is a reason to run a round now (the caller may also debounce): import, merge, answer
    if (this.o.pumpOnFrame === false || !round) return;
    const p = this.byProjectId.get((f.body as { project?: string }).project ?? '');
    if (p) void p.pump().catch((cause) => reportFailure({ what: 'run a project-files round after a message', cause, where: 'mesh.files' }));
  }
  /** Say hello for every project (the service calls this when the relay connection is (re)made): a device that was away tells the others where it is, and what was left unsent to it goes now. */
  helloAll(): void { this.large.retry(); for (const p of this.projects.values()) void p.hello().catch((cause) => reportFailure({ what: 'tell the other devices where this project stands', cause, where: 'mesh.files' })); }
  unknown = 0;
}
