// Claude Code keeps its own notes about a project outside the project, in ~/.claude/projects/<name made from the folder's path on that computer>/memory.
// A copy of them travels in the project's history under .youcoded/claude-notes/, and is copied back into each computer's own notes folder. Nothing else under ~/.claude is read or written.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ccProjectSlug } from '../../slug-encoding';
import { ensureDir, writeFileDurable } from '../fs-durable';
import { cannotTravel, neverSyncRule, NOTES_DIR, NOTES_INDEX } from './inbound';

export const NOTE_MAX_BYTES = 1024 * 1024;
/** What the notes folder and the project's copy last agreed on, so that "deleted here" is told apart from "not arrived yet". */
export interface NotesRecord { dir: string; seen: Record<string, string> }
export interface NotesOptions { root: string; claudeProjects: string; get(): NotesRecord | undefined; set(r: NotesRecord): Promise<void> }

const hash = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const travels = (name: string): boolean => name.endsWith('.md') && !cannotTravel(NOTES_DIR + name) && !neverSyncRule(NOTES_DIR + name);

/** A real folder's notes. `kept`: names that are there but do not travel (a link, too big), which are never read, written or taken for deleted. Null: not a real folder. */
async function read(dir: string): Promise<{ there: boolean; notes: Map<string, Buffer>; kept: Set<string> } | null> {
  const stat = await fs.promises.lstat(dir).catch(() => null /* benign: no such folder */);
  const notes = new Map<string, Buffer>(); const kept = new Set<string>();
  if (!stat) return { there: false, notes, kept };
  if (!stat.isDirectory()) return null;
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (!travels(e.name)) continue;
    const at = path.join(dir, e.name);
    if (e.isFile() && (await fs.promises.stat(at)).size <= NOTE_MAX_BYTES) notes.set(e.name, await fs.promises.readFile(at));
    else kept.add(e.name);
  }
  return { there: true, notes, kept };
}

/** Brings the notes folder and the project's copy to the same content; returns the copy's files, to be saved into the history. Run before every save and after every change taken in. */
export async function settleNotes(o: NotesOptions): Promise<Array<{ path: string }>> {
  // (Claude Code names the folder after the real path)
  const real = await fs.promises.realpath(o.root);
  const dir = path.join(o.claudeProjects, ccProjectSlug(real), 'memory');
  const copyDir = path.join(o.root, ...NOTES_DIR.split('/').filter(Boolean));
  if (await fs.promises.lstat(path.join(o.root, '.youcoded')).then((s) => !s.isDirectory(), () => false /* benign: made below if needed */)) return [];
  const here = await read(dir); const copy = await read(copyDir);
  if (!here || !copy) return [];
  const record = o.get();
  // WHY nothing counts as deleted when the notes folder is gone or has another name (the project was moved or renamed): it would delete the notes on every computer
  const known = record?.dir === dir && here.there ? record.seen : {};
  const seen: Record<string, string> = {};
  const put = async (into: string, side: Map<string, Buffer>, name: string, bytes: Buffer | undefined): Promise<void> => {
    if (bytes) { await ensureDir(into); await writeFileDurable(path.join(into, name), bytes, 0o600, true); side.set(name, bytes); }
    else { await fs.promises.rm(path.join(into, name), { force: true }); side.delete(name); }
  };
  for (const name of [...new Set([...here.notes.keys(), ...copy.notes.keys(), ...Object.keys(known)])].sort()) {
    if (here.kept.has(name) || copy.kept.has(name)) continue;
    const h = here.notes.get(name); const c = copy.notes.get(name); const was = known[name];
    if (!(h && c ? h.equals(c) : h === c)) {
      if (h && was === hash(h)) await put(dir, here.notes, name, c);
      else if (c && was === hash(c)) await put(copyDir, copy.notes, name, h);
      else if (!h) await put(dir, here.notes, name, c);
      else if (!c) await put(copyDir, copy.notes, name, h);
      else if (name === NOTES_INDEX) {
        const have = new Set(h.toString('utf8').split('\n'));
        const more = c.toString('utf8').split('\n').filter((l) => l && !have.has(l));
        const both = more.length ? Buffer.from(`${h.toString('utf8').replace(/\n?$/, '\n')}${more.join('\n')}\n`) : h;
        await put(dir, here.notes, name, both); await put(copyDir, copy.notes, name, both);
      } else {
        const aside = `${name.slice(0, -'.md'.length)} (from your other computer).md`;
        if (!here.notes.has(aside)) { await put(dir, here.notes, aside, c); await put(copyDir, copy.notes, aside, c); seen[aside] = hash(c); }
        else continue;   // both versions stay where they are until the first such copy is dealt with
        await put(copyDir, copy.notes, name, h);
      }
    }
    const now = here.notes.get(name); if (now) seen[name] = hash(now);
  }
  if (record?.dir !== dir || JSON.stringify(record.seen) !== JSON.stringify(seen)) { if (record || Object.keys(seen).length) await o.set({ dir, seen }); }
  return [...copy.notes.keys()].map((name) => ({ path: NOTES_DIR + name }));
}
