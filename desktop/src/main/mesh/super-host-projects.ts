// A super-host holds everything (owner): it copies every project the other devices share, by itself, with the same copy job a
// person's "copy this chat's project" uses (files/fetcher.ts: room checked first, one at a time, continues after a restart,
// default place, never over a folder that is there). This file only decides what to ask for next.
import { reportFailure } from '../report-failure';
import type { FetchFailure } from './files/fetcher';
import type { ListedProject } from './files/fetch-wire';

/** The name a project goes by where the copy job expects a chat: the holder reads it as "this project, not a chat's". */
export const PROJECT_REF = 'project:';
export const projectRef = (id: string): string => `${PROJECT_REF}${id}`;
const LOOK_MS = 60_000;

export interface WaitingProject { name: string; reason: FetchFailure['reason'] }
export interface SuperHostProjectsPort {
  holdsRole(): boolean;
  /** Other devices that are on (hex). */
  online(): Promise<string[]>;
  list(deviceHex: string): Promise<ListedProject[] | null>;
  /** This device already has the project (by its id). */
  have(id: string): Promise<boolean>;
  /** The one copy job; refuses `busy` while another runs. */
  start(ref: string): Promise<{ ok: true } | { ok: false; failure: FetchFailure }>;
  timer(fn: () => void, ms: number): { cancel(): void };
}

export class SuperHostProjects {
  /** ref -> the folder as the other device has it (the copy job's "which folder is this about"). */
  readonly #folders = new Map<string, string>();
  readonly #waiting = new Map<string, WaitingProject>();
  #timer: { cancel(): void } | null = null;
  #looking: Promise<void> | null = null;
  #stopped = false;
  constructor(private readonly p: SuperHostProjectsPort) {}

  folderOf(ref: string): string | null { return this.#folders.get(ref) ?? null; }
  /** Projects that cannot be copied right now, and why. */
  waiting(): WaitingProject[] { return [...this.#waiting.values()]; }
  start(): void { this.#stopped = false; this.#arm(LOOK_MS); }
  stop(): void { this.#stopped = true; this.#timer?.cancel(); this.#timer = null; }
  /** Something changed (a device came on, a copy ended, the role was turned on): look soon instead of at the next tick. */
  soon(): void { if (!this.#stopped) this.#arm(2_000); }
  #arm(ms: number): void {
    this.#timer?.cancel();
    this.#timer = this.p.timer(() => { void this.look().finally(() => { if (!this.#stopped) this.#arm(LOOK_MS); }); }, ms);
  }
  /** One look: start the first copy that can start. WHY it then returns: one project at a time; the next look takes the next. */
  look(): Promise<void> {
    this.#looking ??= this.#lookOnce().catch((cause) => reportFailure({ what: 'copy the other devices\' projects to this super-host (tried again in a minute)', cause, where: 'mesh.super-host-projects' })).finally(() => { this.#looking = null; });
    return this.#looking;
  }
  async #lookOnce(): Promise<void> {
    if (!this.p.holdsRole()) { this.#waiting.clear(); return; } // what was copied stays
    const seen = new Set<string>();
    for (const device of await this.p.online()) {
      for (const project of (await this.p.list(device)) ?? []) {
        if (seen.has(project.id)) continue;
        seen.add(project.id);
        if (await this.p.have(project.id)) { this.#waiting.delete(project.id); continue; }
        const ref = projectRef(project.id);
        this.#folders.set(ref, project.folder);
        const r = await this.p.start(ref);
        if (r.ok) { this.#waiting.delete(project.id); return; }
        if (r.failure.reason === 'busy') return;
        this.#waiting.set(project.id, { name: project.name, reason: r.failure.reason });
      }
    }
  }
}
