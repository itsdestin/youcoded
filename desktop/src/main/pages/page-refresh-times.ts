// The time of each page's last good update, kept across restarts: without it an offline page showed old numbers
// with no age. Its own small file, written at most once a minute, so a page that fetches every second never
// touches the approvals file (design §3, finding 10).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../atomic-write';
import { reportFailure } from '../report-failure';
import type { PageRefreshState } from '../../shared/pages-types';

const WRITE_EVERY_MS = 60_000;
const FIRST_WRITE_MS = 1_000;

export class PageRefreshTimes {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastWrite = 0;
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();
  /** Read once; a listing waits on it so the first one after a restart already has the ages. */
  readonly loaded: Promise<void>;

  constructor(private readonly file: () => string, private readonly states: Map<string, PageRefreshState>) {
    this.loaded = this.load();
  }

  private async load(): Promise<void> {
    try {
      const saved = (JSON.parse(await fs.readFile(this.file(), 'utf8')) as { at?: Record<string, unknown> }).at ?? {};
      for (const [id, at] of Object.entries(saved)) {
        if (typeof at === 'string' && !this.states.has(id)) this.states.set(id, { at, failed: false });
      }
    } catch { /* benign: nothing saved yet, or unreadable: pages say "Not updated yet" until they update */ }
  }

  changed(): void {
    this.dirty = true;
    this.timer ??= setTimeout(() => { void this.flush(); }, Math.max(FIRST_WRITE_MS, this.lastWrite + WRITE_EVERY_MS - Date.now()));
  }

  /** Write what is waiting now (quitting, tests). */
  flush(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return this.writing;
    this.dirty = false;
    this.lastWrite = Date.now();
    this.writing = this.writing.then(async () => {
      await this.loaded;
      const at = Object.fromEntries([...this.states].flatMap(([id, s]) => (s.at ? [[id, s.at]] : [])));
      await fs.mkdir(path.dirname(this.file()), { recursive: true });
      await atomicWrite(this.file(), JSON.stringify({ v: 1, at }));
    }).catch((cause: unknown) => reportFailure({ what: 'save when pages last updated', cause, where: 'PageRefreshTimes.flush' }));
    return this.writing;
  }
}
