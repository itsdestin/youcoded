// A super-host holds everything (owner): it copies every project the other devices share, by itself, with the same copy job a
// person's "copy this chat's project" uses (files/fetcher.ts: room checked first, one at a time, continues after a restart,
// default place, never over a folder that is there). This file only decides what to ask for next.
import { reportFailure } from '../report-failure';
import type { FetchFailure } from './files/fetcher';
import type { ListedProject } from './files/fetch-wire';

/** The name a project goes by where the copy job expects a chat: the holder reads it as "this project, not a chat's". */
export const PROJECT_REF = 'project:';
const projectRef = (id: string): string => `${PROJECT_REF}${id}`;
const LOOK_MS = 60_000;
// (while catching up: so "done" is said soon after it is true)
const CATCHING_UP_LOOK_MS = 10_000;

/** `from`: the device that has the project (the "Is this the same project?" question names it). */
export interface WaitingProject { name: string; reason: FetchFailure['reason']; from: string }
/** What a super-host tells the group about itself (a screenless one has nobody else to show it to), as one set-wide setting. `by` = its device id: a status left by an earlier super-host is not shown. */
export interface SuperHostStatus { restartRefused: boolean; waiting: WaitingProject[]; /** It is still fetching chats or projects. */ catchingUp?: true }
const STATUS_MAX = 8000;
export function statusText(by: string, s: SuperHostStatus): string {
  const waiting = [...s.waiting];
  for (;;) {
    const text = JSON.stringify({ by, restartRefused: s.restartRefused, waiting, ...(s.catchingUp ? { catchingUp: true } : {}) });
    if (text.length <= STATUS_MAX || !waiting.length) return text;
    waiting.pop();
  }
}
export function readStatus(text: unknown, holder: string): SuperHostStatus | null {
  if (typeof text !== 'string') return null;
  try {
    const v = JSON.parse(text) as { by?: unknown; restartRefused?: unknown; waiting?: unknown; catchingUp?: unknown };
    if (v.by !== holder || !Array.isArray(v.waiting)) return null;
    return { restartRefused: v.restartRefused === true, waiting: (v.waiting as WaitingProject[]).filter((w) => typeof w?.name === 'string' && typeof w.reason === 'string' && typeof w.from === 'string'), ...(v.catchingUp === true ? { catchingUp: true as const } : {}) };
  } catch { return null; /* benign: not ours to read (a newer build's shape) */ }
}
export interface SuperHostProjectsPort {
  holdsRole(): boolean;
  /** Other devices that are on (hex). */
  online(): Promise<string[]>;
  list(deviceHex: string): Promise<ListedProject[] | null>;
  nameOf(deviceHex: string): string;
  /** This device already has the project (by its id). */
  have(id: string): Promise<boolean>;
  /** The one copy job; refuses `busy` while another runs. */
  start(ref: string): Promise<{ ok: true } | { ok: false; failure: FetchFailure }>;
  timer(fn: () => void, ms: number): { cancel(): void };
  /** After each look: tell the group how things stand (nothing is sent when it has not changed). */
  publish(waiting: WaitingProject[]): Promise<void>;
  catchingUp(): boolean;
}

export class SuperHostProjects {
  /** ref -> the folder as the other device has it (the copy job's "which folder is this about"). */
  readonly #folders = new Map<string, string>();
  readonly #waiting = new Map<string, WaitingProject>();
  #timer: { cancel(): void } | null = null;
  #looking: Promise<void> | null = null;
  #stopped = true; // WHY: nothing is looked at before start(), which follows the sweep that finishes copies a restart cut short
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
    this.#timer = this.p.timer(() => { void this.look().finally(() => { if (!this.#stopped) this.#arm(this.p.catchingUp() ? CATCHING_UP_LOOK_MS : LOOK_MS); }); }, ms);
  }
  /** One look: start the first copy that can start. WHY it then returns: one project at a time; the next look takes the next. */
  look(): Promise<void> {
    this.#looking ??= this.#lookOnce().then(() => this.p.publish(this.waiting())).catch((cause) => reportFailure({ what: 'copy the other devices\' projects to this super-host (tried again in a minute)', cause, where: 'mesh.super-host-projects' })).finally(() => { this.#looking = null; });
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
        this.#waiting.set(project.id, { name: project.name, reason: r.failure.reason, from: this.p.nameOf(device) });
      }
    }
  }
}
