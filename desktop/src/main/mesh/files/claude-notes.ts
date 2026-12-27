// Claude Code keeps its own notes about a project outside the project, in ~/.claude/projects/<name made from the folder's path on that computer>/memory.
// They travel in the project's history under .youcoded/claude-notes/. Nothing else under ~/.claude is read or written.
// WHY the files under .youcoded/claude-notes are only ever written, never read: Claude reads its notes folder as its own, so only what another of the person's computers sent through sync goes
// into it. A file that sits in the project folder (cloned, downloaded, unzipped, pulled) is not such a thing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ccProjectSlug } from '../../slug-encoding';
import { ensureDir, writeFileDurable } from '../fs-durable';
import { transcriptCwds } from '../transcript-place';
import { cannotTravel, neverSyncRule, NOTES_DIR, NOTES_INDEX } from './inbound';

export const NOTE_MAX_BYTES = 1024 * 1024;
/** What the notes folder and the history last agreed on, so that "deleted here" is told apart from "not arrived yet". */
export interface NotesRecord { dir: string; seen: Record<string, string> }
export interface NotesOptions {
  root: string; claudeProjects: string; get(): NotesRecord | undefined; set(r: NotesRecord): Promise<void>;
  /** The notes as this computer's history holds them. */
  saved(): Promise<Map<string, Buffer>>;
}

const hash = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
export const travels = (name: string): boolean => name.endsWith('.md') && !name.includes('/') && !cannotTravel(NOTES_DIR + name) && !neverSyncRule(NOTES_DIR + name);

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

/** Claude Code's name for a folder drops punctuation, so two folders can share one notes folder. Then nothing of it travels: which folder a note is about cannot be told. */
async function sharedWithAnotherFolder(projectDir: string, real: string): Promise<boolean> {
  for (const cwd of await transcriptCwds(projectDir, Infinity)) {
    if (ccProjectSlug(cwd) !== path.basename(projectDir)) continue;
    const other = await fs.promises.realpath(cwd).catch(() => null /* benign: that folder is gone, so it is not writing notes */);
    if (other && other !== real) return true;
  }
  return false;
}

const union = (mine: Buffer, theirs: Buffer): Buffer => {
  const have = new Set(mine.toString('utf8').split('\n'));
  const more = theirs.toString('utf8').split('\n').filter((l) => l && !have.has(l));
  return more.length ? Buffer.from(`${mine.toString('utf8').replace(/\n?$/, '\n')}${more.join('\n')}\n`) : mine;
};

/**
 * Before a save (no `brought`): what changed in the notes folder goes into the history's copy. After another computer's change is taken in, `brought` holds the notes it changed (undefined =
 * removed), and only those are written into the notes folder. Returns the copy's files, to be saved into the history.
 */
export async function settleNotes(o: NotesOptions, brought?: Map<string, Buffer | undefined>): Promise<Array<{ path: string }>> {
  // (Claude Code names the folder after the real path)
  const real = await fs.promises.realpath(o.root);
  const projectDir = path.join(o.claudeProjects, ccProjectSlug(real));
  const dir = path.join(projectDir, 'memory');
  const copyDir = path.join(o.root, ...NOTES_DIR.split('/').filter(Boolean));
  if (await fs.promises.lstat(path.join(o.root, '.youcoded')).then((s) => !s.isDirectory(), () => false /* benign: made below if needed */)) return [];
  const here = await read(dir); const copy = await read(copyDir);
  if (!here || !copy || await sharedWithAnotherFolder(projectDir, real)) return [];
  const saved = await o.saved(); const want = new Map(saved);
  const record = o.get();
  // WHY nothing counts as deleted when the notes folder is gone or has another name (the project was moved or renamed): it would delete the notes on every computer
  const seen: Record<string, string> = record?.dir === dir && here.there ? { ...record.seen } : {};
  const put = async (into: string, side: Map<string, Buffer>, name: string, bytes: Buffer | undefined): Promise<void> => {
    if (bytes) { await ensureDir(into); await writeFileDurable(path.join(into, name), bytes, 0o600, true); side.set(name, bytes); }
    else { await fs.promises.rm(path.join(into, name), { force: true }); side.delete(name); }
  };
  // a moved or renamed project: its notes are still under the old name, on this same computer
  if (record && record.dir !== dir && here.notes.size === 0 && path.dirname(path.dirname(record.dir)) === o.claudeProjects) {
    for (const [name, bytes] of (await read(record.dir))?.notes ?? []) if (!here.kept.has(name)) await put(dir, here.notes, name, bytes);
  }
  for (const [name, theirs] of brought ?? []) {
    if (here.kept.has(name)) continue;
    const mine = here.notes.get(name);
    const unchanged = mine !== undefined && seen[name] === hash(mine);
    if (!mine || unchanged || (theirs && mine.equals(theirs))) await put(dir, here.notes, name, theirs);
    else if (theirs && name === NOTES_INDEX) await put(dir, here.notes, name, union(mine, theirs));
    else if (theirs) {
      let aside = `${name.slice(0, -'.md'.length)} (from your other computer).md`;
      for (let n = 2; here.kept.has(aside) || (here.notes.has(aside) && !here.notes.get(aside)!.equals(theirs)); n++) aside = `${name.slice(0, -'.md'.length)} (from your other computer ${n}).md`;
      await put(dir, here.notes, aside, theirs);
    }
    // what the history holds; a note that differs here (or outlived a removal there) goes back into it below
    if (theirs) seen[name] = hash(theirs); else delete seen[name];
  }
  for (const name of new Set([...here.notes.keys(), ...Object.keys(seen)])) {
    if (here.kept.has(name)) continue;
    const mine = here.notes.get(name);
    // WHY remembered until the history has dropped it too: the save that notices a removal has already gathered its files, so it takes the next one to record it
    if (!mine) { want.delete(name); if (!saved.has(name)) delete seen[name]; continue; }
    if (seen[name] === hash(mine)) continue;
    const held = want.get(name);
    // two versions that never met here (a history that already had one): the lists are joined, and neither other note is written over
    if (seen[name] === undefined && held && !held.equals(mine)) { if (name === NOTES_INDEX) want.set(name, union(held, mine)); continue; }
    want.set(name, mine); seen[name] = hash(mine);
  }
  // only files the history holds or is about to are written; anything else found there is left alone and not saved
  for (const name of new Set([...saved.keys(), ...want.keys()])) {
    if (copy.kept.has(name)) continue;
    const bytes = want.get(name); const there = copy.notes.get(name);
    if (bytes ? !there?.equals(bytes) : there) await put(copyDir, copy.notes, name, bytes);
  }
  if (record?.dir !== dir || JSON.stringify(record.seen) !== JSON.stringify(seen)) { if (record || Object.keys(seen).length) await o.set({ dir, seen }); }
  return [...want.keys()].filter((name) => copy.notes.has(name)).map((name) => ({ path: NOTES_DIR + name }));
}
