// HOW this device knows whether a rewritten file (list.ts isRewritable) may be replaced. Each such file carries the fingerprints of the versions it grew from. They travel with it, so
// "their copy grew from mine" (mine is untouched since the two matched) is true however many devices it passed through; when neither grew from the other, both were changed.
import * as fsp from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileDurable } from '../fs-durable';

const KEPT = 64;
type Files = Record<string, { h: string; past: string[] }>;

/** A YouCoded chat's helper notes name each report by the full path on the computer that wrote it: those paths differ by device, so they are not part of the version. */
function versionOf(key: string, bytes: Buffer): string {
  let same = bytes;
  if (key.endsWith('delegations.json')) {
    try {
      const j = JSON.parse(bytes.toString('utf8')) as { delegations?: Array<{ reportPath?: unknown }> };
      for (const d of j.delegations ?? []) if (typeof d.reportPath === 'string') d.reportPath = d.reportPath.split(/[/\\]/).pop() ?? '';
      same = Buffer.from(JSON.stringify(j));
    } catch { /* benign: not the shape we know: compared as it is */ }
  }
  return createHash('sha256').update(same).digest('hex').slice(0, 16);
}

/** The same fingerprint of a file on disk, without holding a large one in memory. */
export async function versionOfFile(key: string, file: string): Promise<string> {
  if (key.endsWith('delegations.json')) return versionOf(key, await fsp.readFile(file));
  const h = createHash('sha256');
  for await (const b of createReadStream(file)) h.update(b as Buffer);
  return h.digest('hex').slice(0, 16);
}

export class Lineage {
  readonly #dir: string;
  #turn: Promise<unknown> = Promise.resolve();
  // WHY kept in memory and written by `flush`: a chat can have thousands of rewritten files, and writing the whole record after each made a first copy take minutes. A crash
  // before the write only makes those copies count as changed, which keeps the other one aside.
  readonly #read = new Map<string, Files>();
  readonly #unsaved = new Set<string>();
  constructor(dir: string) { this.#dir = dir; }
  #file(chat: string): string { return path.join(this.#dir, `${createHash('sha256').update(chat).digest('hex').slice(0, 40)}.json`); }
  /** Write what changed. */
  flush(): Promise<void> {
    const run = this.#turn.then(async () => {
      for (const chat of [...this.#unsaved]) {
        await fsp.mkdir(this.#dir, { recursive: true, mode: 0o700 });
        await writeFileDurable(this.#file(chat), Buffer.from(JSON.stringify(this.#read.get(chat))));
        this.#unsaved.delete(chat);
      }
    });
    this.#turn = run.catch(() => undefined /* benign: the caller gets the failure; tried again at the next write */);
    return run;
  }

  /** Drop what is remembered of these files (they were deleted for good; a key can hold a file's name). */
  forget(chat: string, keys: ReadonlySet<string>): Promise<void> {
    const run = this.#turn.then(async () => {
      const all = this.#read.get(chat) ?? await fsp.readFile(this.#file(chat), 'utf8').then((s) => JSON.parse(s) as Files).catch(() => null /* benign: nothing remembered */);
      if (!all || !Object.keys(all).some((k) => keys.has(k))) return;
      for (const k of keys) delete all[k];
      this.#read.set(chat, all);
      await writeFileDurable(this.#file(chat), Buffer.from(JSON.stringify(all)));
    });
    this.#turn = run.catch(() => undefined /* benign: the caller gets the failure; tried again */);
    return run;
  }
  /** Our copy of `key` is `version` now. Answers the versions it grew from. */
  observe(chat: string, key: string, version: string): Promise<string[]> { return this.#change(chat, key, (e) => ({ h: version, past: e ? [...e.past, e.h] : [] })); }
  /** Our copy became `version`, which grew from `older` (and from whatever ours was). */
  adopt(chat: string, key: string, version: string, older: string[]): Promise<string[]> { return this.#change(chat, key, (e) => ({ h: version, past: [...(e ? [...e.past, e.h] : []), ...older] })); }
  /** Our copy won over `older`: it counts as grown from them, so the device that had them takes ours. */
  settle(chat: string, key: string, version: string, older: string[]): Promise<string[]> { return this.#change(chat, key, (e) => ({ h: version, past: [...older, ...(e ? [...e.past, e.h] : [])] })); }

  #change(chat: string, key: string, next: (e: Files[string] | undefined) => Files[string]): Promise<string[]> {
    const run = this.#turn.then(async () => {
      let all = this.#read.get(chat);
      if (!all) {
        all = await fsp.readFile(this.#file(chat), 'utf8').then((s) => JSON.parse(s) as Files).catch(() => ({}) as Files /* benign: none yet, or unreadable: copies then count as changed, and are kept aside */);
        this.#read.set(chat, all);
      }
      const old = Object.hasOwn(all, key) ? all[key] : undefined;
      const e = next(old);
      // newest last, each once, without the current one
      e.past = [...new Set(e.past.reverse())].reverse().filter((v) => v !== e.h).slice(-KEPT);
      if (JSON.stringify(e) !== JSON.stringify(old)) { all[key] = e; this.#unsaved.add(chat); }
      return e.past;
    });
    this.#turn = run.catch(() => undefined /* benign: the caller gets the failure; this copy only keeps it from blocking the next */);
    return run;
  }
}
