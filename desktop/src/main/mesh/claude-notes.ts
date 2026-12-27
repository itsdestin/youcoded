// Claude Code keeps its own notes about a project outside the project, in ~/.claude/projects/<name made from the folder's path on that computer>/memory.
// They travel between the person's own computers as personal data (newest.ts: one signed value per note and computer), never through the project folder or its history: whoever made a
// project can write to those. Which project a note belongs to comes from this computer's own list of synced projects. Nothing else under ~/.claude is read or written.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ccProjectSlug } from '../slug-encoding';
import { ensureDir, writeFileDurable } from './fs-durable';
import { neverSyncRule } from './files/inbound';
import type { NewestValue } from './newest';
import { transcriptCwds } from './transcript-place';

/** The list of all notes, to which both computers keep adding: their lines are combined, never one version over the other. */
const INDEX = 'MEMORY.md';
const NOTE_MAX_BYTES = 1024 * 1024;
/** The longest value the channel holds (newest.ts): about 40 KB of notes once compressed. A longer note stays on its computer. */
const VALUE_MAX = 16_000;

const hash = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
export const notesKey = (projectId: string): string => `rec:notes:${hash(projectId).slice(0, 40)}`;
const travels = (name: string): boolean => name.endsWith('.md') && !/[/\\\0]/.test(name) && !name.startsWith('.') && !neverSyncRule(name);

export interface NotesOptions {
  folder: string; claudeProjects: string; projectId: string;
  /** Where this computer remembers what its notes folder and the channel last agreed on (in the app's own data). */
  record: string;
  all(key: string): NewestValue[];
  set(key: string, name: string, value: string): Promise<unknown>;
  log(line: string): void;
  /** This computer's id on the channel. */
  self: string;
}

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

const short = (b: Buffer): string => hash(b).slice(0, 16);
interface Stated { bytes: Buffer | null; at: number; chain: string[] }

/** The newest statement about each note, from any computer. `bytes` null: removed. `chain`: that version and the ones it was made from. */
function stated(values: NewestValue[]): Map<string, Stated> {
  const out = new Map<string, Stated>();
  for (const v of [...values].sort((a, b) => a.at - b.at || a.writer.localeCompare(b.writer))) {
    try {
      const j = JSON.parse(v.value) as { f?: unknown; z?: unknown; a?: unknown };
      if (typeof j.f !== 'string' || typeof j.z !== 'string' || !travels(j.f)) continue;
      out.set(j.f, { bytes: j.z ? gunzipSync(Buffer.from(j.z, 'base64'), { maxOutputLength: NOTE_MAX_BYTES }) : null, at: v.at, chain: Array.isArray(j.a) ? j.a.map(String) : [] });
    } catch { /* benign: a value that cannot be read says nothing about any note */ }
  }
  return out;
}

/** Both lists' lines, each once, in the first one's order with the other's missing ones at the end. */
const union = (first: Buffer, second: Buffer): Buffer => {
  const have = new Set(first.toString('utf8').split('\n'));
  const more = second.toString('utf8').split('\n').filter((l) => l && !have.has(l));
  return more.length ? Buffer.from(`${first.toString('utf8').replace(/\n?$/, '\n')}${more.join('\n')}\n`) : first;
};
/** Writes `bytes` beside the note as `<name>-2.md` (or the next free number; not again if one already holds them) and lists it where the notes list links the first. */
async function keepBeside(dir: string, name: string, bytes: Buffer): Promise<string | null> {
  for (let n = 2; n < 20; n++) {
    const copy = name.replace(/\.md$/, `-${n}.md`);
    const have = await fs.promises.readFile(path.join(dir, copy)).catch(() => null /* benign: free */);
    if (have?.equals(bytes)) return copy;
    if (have || !travels(copy)) continue;
    await writeFileDurable(path.join(dir, copy), bytes, 0o600, true);
    const list = await fs.promises.readFile(path.join(dir, INDEX), 'utf8').catch(() => '' /* benign: no list */);
    const lines = list.split('\n').filter((l) => l.includes(`](${name})`)).map((l) => l.replaceAll(`](${name})`, `](${copy})`));
    if (lines.length) await writeFileDurable(path.join(dir, INDEX), union(Buffer.from(list), Buffer.from(lines.join('\n'))), 0o600, true);
    return copy;
  }
  return null;
}
/** Each too-long note is named in the log once per run, not at every save. */
const toldTooLong = new Set<string>();

const running = new Map<string, Promise<void>>();

/** What was agreed last time: per note, the version and the ones it was made from. */
async function readRecord(file: string, dir: string, there: boolean): Promise<{ text: string | null; seen: Record<string, string[]> }> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: nothing agreed yet */);
  let record: { dir?: string; seen?: Record<string, string[]> } = {};
  try { if (text) record = JSON.parse(text) as typeof record; } catch { /* benign: unreadable reads as nothing agreed, which deletes nothing */ }
  // WHY nothing counts as deleted when the notes folder is gone or has another name (the project was moved or renamed): it would delete the notes on every computer
  return { text, seen: record.dir === dir && there ? { ...record.seen } : {} };
}

/** Brings this computer's notes folder for a synced project and the channel together; one at a time per project. */
export function settleNotes(o: NotesOptions): Promise<void> {
  const run = (running.get(o.record) ?? Promise.resolve()).then(() => settle(o), () => settle(o));
  running.set(o.record, run);
  return run;
}

async function settle(o: NotesOptions): Promise<void> {
  // (Claude Code names the folder after the real path)
  const real = await fs.promises.realpath(o.folder);
  const projectDir = path.join(o.claudeProjects, ccProjectSlug(real));
  const dir = path.join(projectDir, 'memory');
  const here = await read(dir);
  if (!here || await sharedWithAnotherFolder(projectDir, real)) return;
  const key = notesKey(o.projectId);
  const there = stated(o.all(key));
  const { text, seen } = await readRecord(o.record, dir, here.there);
  const ownText = new Set([...stated(o.all(key).filter((v) => v.writer === o.self))].filter(([, v]) => v.bytes).map(([n]) => n));
  const send = async (name: string, mine: Buffer | undefined, chain: string[]): Promise<boolean> => {
    const value = JSON.stringify({ f: name, z: mine ? gzipSync(mine).toString('base64') : '', a: chain });
    if (value.length > VALUE_MAX) return false;
    await o.set(key, hash(name).slice(0, 40), value);
    return true;
  };
  // (the list last: keeping a second copy of a note adds a line to it)
  const names = [...new Set([...here.notes.keys(), ...there.keys(), ...Object.keys(seen)])].sort((x, y) => Number(x === INDEX) - Number(y === INDEX));
  for (const name of names) {
    if (here.kept.has(name)) continue;
    let mine = name === INDEX ? await fs.promises.readFile(path.join(dir, name)).catch(() => undefined /* benign: none */) : here.notes.get(name); const other = there.get(name);
    const m = mine ? short(mine) : ''; const t = other ? (other.bytes ? short(other.bytes) : '') : undefined; const was = seen[name]?.[0] ?? '';
    const agree = (chain: string[]): void => { if (chain[0]) seen[name] = chain.slice(0, 16); else delete seen[name]; };
    // WHY: each computer's own last value stays stored on every computer, so a removed note's text is blanked by whoever had sent it
    if (other && !other.bytes && ownText.has(name) && (!mine || m === was)) await send(name, undefined, []);
    if (m === t) { agree(m ? [m, ...other!.chain.filter((h) => h !== m)] : []); continue; }
    const newer = async (): Promise<boolean> => (await fs.promises.stat(path.join(dir, name))).mtimeMs > other!.at;
    let take = false;
    // WHY the list is combined even when this computer's copy was already sent: the other one may have written its copy without having seen it
    if (name === INDEX && mine && other?.bytes) {
      const both = await newer() ? union(mine, other.bytes) : union(other.bytes, mine);
      if (!both.equals(mine)) { mine = both; await writeFileDurable(path.join(dir, name), mine, 0o600, true); }
      if (short(mine) === t) { agree(other.chain); continue; }
    } else if (t !== undefined) {
      // changed here only, or there only: the change; on both: an edit beats a removal, and of two edits the newer one stays
      take = m === was || (t !== was && (!mine || (!!other!.bytes && !await newer())));
    } else if (!mine) continue;
    if (take) {
      if (other!.bytes) {
        // WHY kept: the two share no earlier version (each computer had its own before they ever met), so neither text is an update of the other
        if (name !== INDEX && mine && ![m, ...(seen[name] ?? [])].some((h) => other!.chain.includes(h))) {
          const copy = await keepBeside(dir, name, mine);
          if (copy && !names.includes(copy)) { here.notes.set(copy, mine); names.splice(names.length - (names.at(-1) === INDEX ? 1 : 0), 0, copy); }
        }
        await ensureDir(dir); await writeFileDurable(path.join(dir, name), other!.bytes, 0o600, true);
      } else await fs.promises.rm(path.join(dir, name), { force: true });
      agree(other!.bytes ? other!.chain : []);
      continue;
    }
    const chain = mine ? [short(mine), ...(seen[name] ?? []).filter((h) => h !== short(mine!))].slice(0, 16) : [];
    if (!await send(name, mine, chain)) {
      if (!toldTooLong.has(path.join(dir, name))) { toldTooLong.add(path.join(dir, name)); o.log('a note about this project is too long to send to the other computers, so it stays on this one'); }
      continue;
    }
    agree(chain);
  }
  const next = JSON.stringify({ dir, seen });
  if (next !== text && (text !== null || Object.keys(seen).length)) { await ensureDir(path.dirname(o.record)); await writeFileDurable(o.record, Buffer.from(next), 0o600, true); }
}
