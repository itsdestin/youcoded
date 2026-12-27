// The files this device and one other device last both held, kept OUTSIDE the hidden history (mesh-files/agreed/), so that a history lost to damage can be joined again without bringing
// deleted files back. WHY a list and not a commit id: the objects a commit id names are what gets lost.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from '../fs-durable';

export interface AgreedEntry { mode: string; oid: string }
interface Saved { folder: string; commit: string; files: Array<[string, string, string]> }
const sum = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

export class AgreedRecords {
  constructor(private readonly dir: string) {}

  async write(peer: string, { folder, commit, files }: { folder: string; commit: string; files: Map<string, AgreedEntry> }): Promise<void> {
    const body = JSON.stringify({ folder, commit, files: [...files].map(([p, e]) => [e.mode, e.oid, p]) } satisfies Saved);
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileDurable(path.join(this.dir, peer), Buffer.from(`${sum(body)}\n${body}`), 0o600, true);
  }
  /** Null when there is none or it cannot be trusted: the join then only adds, as if nothing had been written. */
  async read(peer: string): Promise<{ folder: string; commit: string; files: Map<string, AgreedEntry> } | null> {
    try {
      const text = await fs.promises.readFile(path.join(this.dir, peer), 'utf8');
      const at = text.indexOf('\n'); const body = text.slice(at + 1);
      if (at < 0 || sum(body) !== text.slice(0, at)) return null;
      const s = JSON.parse(body) as Saved;
      return { folder: s.folder, commit: s.commit, files: new Map(s.files.map(([mode, oid, p]) => [p, { mode, oid }])) };
    } catch { return null; /* benign: see above */ }
  }
  async peers(): Promise<string[]> { return (await fs.promises.readdir(this.dir).catch(() => [] as string[] /* benign: none written */)).filter((n) => /^[0-9a-f]{32}$/.test(n)); }
}
