// What the app last saw of this computer's Antigravity sign-in, kept between runs.
// WHY: the launch check must know at once whether someone can use the app, and asking agy means starting it. Only our own observation
// ("agy answered", "agy said it is signed out", "agy was not found") is kept; agy's sign-in itself is never read or stored.
import fs from 'node:fs';
import { atomicWrite } from '../atomic-write';
import { failureKind } from './helpers';

export const AGY_LAST_STATE_FILE = 'agy-last-state.json';
type Known = 'ready' | 'signed-out' | 'not-installed';

export class AgyLastState {
  private saved: Known | null = null;
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly file: string, private readonly log?: (message: string, data?: Record<string, unknown>) => void) {}

  /** Was agy signed in when we last heard? Anything unreadable is "not known". */
  async signedIn(): Promise<boolean> {
    try { return (JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as { state?: unknown } | null)?.state === 'ready'; }
    catch { return false; /* benign: no file yet, or a torn one; the next observation writes it again */ }
  }

  note(state: Known): void {
    if (state === this.saved) return; // every chat start observes; the file changes only when the answer does
    this.saved = state;
    // WHY a chain: two changes close together must reach the disk in the order they were seen.
    this.writes = this.writes.then(() => this.write(state))
      .catch((error) => { this.saved = null; this.log?.('antigravity last known state could not be saved', { error: failureKind(error) }); });
  }

  /** WHY "not installed" only replaces: most computers never had Antigravity, and they get no file about it. */
  private async write(state: Known): Promise<void> {
    if (state === 'not-installed' && !(await fs.promises.access(this.file).then(() => true, () => false))) return;
    await atomicWrite(this.file, JSON.stringify({ state }), { mode: 0o600 });
  }
}
