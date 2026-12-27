// Quiet updates for the super-host (owner, 2026-12-19): around 3 am local time, and never in the middle of a reply or a move.
// It uses the app's existing update (update-service.ts: the same download, signature check and install-at-quit); this file only decides WHEN to press the same "Restart to update".
//
// RULES
//  * only while the role is on, and only in the night window (03:00 to 05:00 local). A computer asleep at 3 and awake at 3:40 runs it then; one that wakes at 5:10 waits for tomorrow night.
//  * waits while any reply is running or a move/takeover is in progress; looks again a minute later, all night long.
//  * at most TRIES_PER_NIGHT real attempts per night, so a failing install can never loop. A failure is only logged (the existing update status already tells the person in the app).
//  * only an update that installs without a person: Linux packages (a password), a Mac folder that is not writable and a Windows per-machine install cannot, and the AppImage, a Mac user install and a Windows per-user install can. Where it cannot, it does nothing and logs that once.
import fs from 'fs';
import path from 'path';

const NIGHT_START_HOUR = 3;
const NIGHT_END_HOUR = 5;
export const TRIES_PER_NIGHT = 2;
const LOOK_EVERY_MS = 60_000;

export interface NightState { night?: string; tries?: number; passwordNoted?: boolean }
/** 'needs-password' means "cannot be installed without a person at the computer" (an administrator password, or a manual installer). */
export type Plan = 'install' | 'needs-password' | 'nothing';

export interface QuietUpdateDeps {
  roleOn(): boolean;
  now(): number;
  anyReplyRunning(): boolean;
  moveInProgress(): boolean;
  /** What pressing Restart to update would do right now (update-service planRestart). */
  plan(): Promise<Plan>;
  /** Press it quietly: no question, chats reopen. Writes the hidden-start marker first. */
  restart(): Promise<{ restarting: boolean }>;
  readState(): Promise<NightState>;
  writeState(s: NightState): Promise<void>;
  log(what: string, fields?: Record<string, string | number | boolean>): void;
}

/** The night a moment belongs to ("YYYY-MM-DD" of its 03:00 start), or null outside the window. Uses the computer's local clock, so a daylight-saving day needs nothing special. */
export function nightOf(ms: number): string | null {
  const d = new Date(ms);
  const h = d.getHours();
  if (h < NIGHT_START_HOUR || h >= NIGHT_END_HOUR) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export class QuietUpdate {
  #busy = false;
  constructor(private readonly d: QuietUpdateDeps) {}
  /** One look. Returns what happened (for tests and the log). Never throws. */
  async look(): Promise<'not-now' | 'busy' | 'nothing' | 'needs-password' | 'restarting' | 'gave-up' | 'failed'> {
    if (this.#busy) return 'not-now';
    this.#busy = true;
    try {
      if (!this.d.roleOn()) return 'not-now';
      const night = nightOf(this.d.now());
      if (!night) return 'not-now';
      const state = await this.d.readState();
      const mine: NightState = state.night === night ? state : { night };
      if ((mine.tries ?? 0) >= TRIES_PER_NIGHT) return 'gave-up';
      // WHY a night that found "needs a person" stops asking: planning refreshes the release check over the network, and it would repeat every minute until 5
      if (mine.passwordNoted) return 'needs-password';
      // cheap local checks first; the busy answer must be fresh at the moment of restarting, so it is asked again just below
      if (this.d.anyReplyRunning() || this.d.moveInProgress()) return 'busy';
      const plan = await this.d.plan();
      if (plan === 'nothing') return 'nothing';
      if (plan === 'needs-password') { this.d.log('quiet-update-needs-a-person'); await this.d.writeState({ ...mine, passwordNoted: true }); return 'needs-password'; }
      // the plan took time (a network check): look at the chats once more right before the restart
      if (this.d.anyReplyRunning() || this.d.moveInProgress()) return 'busy';
      // WHY written before the restart: if the restart dies half-way, the count still went up and the night cannot loop
      await this.d.writeState({ ...mine, tries: (mine.tries ?? 0) + 1 });
      const r = await this.d.restart();
      return r.restarting ? 'restarting' : 'failed';
    } catch (cause) {
      this.d.log('quiet-update-failed', { why: cause instanceof Error ? cause.message : 'unknown' });
      return 'failed';
    } finally { this.#busy = false; }
  }
}

export function startQuietUpdate(d: QuietUpdateDeps): () => void {
  const q = new QuietUpdate(d);
  const t = setInterval(() => { void q.look(); }, LOOK_EVERY_MS); t.unref?.();
  return () => clearInterval(t);
}

export function fileNightState(userData: string): Pick<QuietUpdateDeps, 'readState' | 'writeState'> {
  const file = path.join(userData, 'super-host-update.json');
  return {
    readState: async () => { try { return JSON.parse(await fs.promises.readFile(file, 'utf8')) as NightState; } catch { return {}; /* benign: no file = no attempts yet */ } },
    writeState: async (s) => { const tmp = `${file}.${process.pid}.tmp`; await fs.promises.writeFile(tmp, JSON.stringify(s), { mode: 0o600 }); await fs.promises.rename(tmp, file); },
  };
}

/** The quiet update's answer to "close your chats and restart?", asked at the last moment before they are closed. WHY here too (review): the busy look happens before the plan, and the plan and the question take time; a reply or a chat move that began since must stop the restart. */
export function quietRestartAnswer(busyNow: () => boolean): () => Promise<{ close: boolean; reopen: boolean }> {
  return async () => ({ close: !busyNow(), reopen: true });
}
