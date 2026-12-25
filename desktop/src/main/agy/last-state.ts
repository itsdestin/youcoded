// The last observed Antigravity sign-in state, kept between runs so launch need not start agy. agy's sign-in is never read.
import fs from 'node:fs';
import { atomicWrite } from '../atomic-write';
import { failureKind } from './helpers';

export const AGY_LAST_STATE_FILE = 'agy-last-state.json';
type Known = 'ready' | 'signed-out' | 'not-installed';

export class AgyLastState {
  private saved: Known | null = null;
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly file: string, private readonly log?: (message: string, data?: Record<string, unknown>) => void) {}

  /** Unreadable = not known. */
  async signedIn(): Promise<boolean> {
    try { return (JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as { state?: unknown } | null)?.state === 'ready'; }
    catch { return false; /* benign: no file yet, or a torn one; the next observation writes it again */ }
  }

  note(state: Known): void {
    if (state === this.saved) return; // every chat start observes; the file changes only when the answer does
    this.saved = state;
    // Chained so writes land in observation order.
    this.writes = this.writes.then(() => this.write(state))
      .catch((error) => { this.saved = null; this.log?.('antigravity last known state could not be saved', { error: failureKind(error) }); });
  }

  /** "not installed" never creates a file: most computers never had Antigravity. */
  private async write(state: Known): Promise<void> {
    if (state === 'not-installed' && !(await fs.promises.access(this.file).then(() => true, () => false))) return;
    await atomicWrite(this.file, JSON.stringify({ state }), { mode: 0o600 });
  }
}
