// THE ONE-TIME IMPORT: chats that exist on a device before the Mesh is turned on become that device's Mesh chats, exactly once (design 2.9 "Existing chats need no moving", 7.2, 7.3).
//
// WHAT ALREADY HAPPENS WITHOUT THIS FILE (read chat-feed.ts first). The chat feed finds every chat file under the chat folders on the device and copies it into the store as this device's own
// version, with a version id that is a plain function of (set, chat, this device, generation 0). Run twice, killed anywhere, it never copies a line twice or makes a second version. So for a chat
// that has its ORIGINAL FILE on the device, "import" is nothing new: the feed is the import. This file does not copy those.
//
// WHAT THIS FILE ADDS: what today's sync holds that the original files do NOT. Today's sync keeps a durable copy of every transcript in the Personal space (`Conversations/<provider>/transcripts/
// <project>/<id>.jsonl`) and keeps it even after the original is gone (conversations/transcript-mirror.ts: "CC's cleanup deleting a local transcript must never delete the synced copy"). So:
//   mirror-only    the original file is gone, the mirror has the chat  -> the chat would be LOST to the Mesh. It is copied into the store under the feed's own generation-0 version id, so if the
//                  original ever reappears the feed finds the lines already there (same bytes, checked) and adds nothing.
//   mirror-longer  the original exists but is a strict prefix of the mirror (the mirror holds more)  -> the missing tail is appended to the same version; the feed later finds the store AHEAD of
//                  the file, which it already treats as fine.
//   differs        the original and the mirror both changed (neither is a prefix of the other)  -> BOTH are kept: the mirror goes in as a second version of the chat (design 7.3: "different:
//                  keep both as versions"). It is listed as "second versions" by the inventory and is for the owner of combining chats to settle. Never merged here.
//   same / file-longer  nothing to add: the feed has it all.
//
// WHY it is idempotent across restarts: the version ids are derived (never invented), every append is checked against the store's own head (the same bytes are skipped, different bytes stop
// the chat with a named conflict), and the mirror file is only ever READ. A marker file is a progress note and a report, never the truth: the store is.
//
// WHAT "COMBINING AT PAIRING" MUST DO (Phase 5, NOT built, the seam this file stops at): two devices that held the same chat each import it as THEIR OWN version (a version id contains the
// writer's device id, so the two cannot be the same id). When the devices pair, the control log's `decide` must settle the two versions of one chat id: identical conversation chains -> one
// chat (the device that last ran it hosts); one a prefix of the other -> the longer stands, the shorter is absorbed, not listed as a second version; different -> "two versions". Until that
// exists the inventory shows such chats as second versions on every device (tests/mesh/switchover-rehearsal.test.ts pins this exact gap).
import * as fsp from 'node:fs/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { hex, type RuntimeKind } from '../store/chain';
import { readFileIfExists, writeFileDurable } from '../fs-durable';
import { reportFailure } from '../../report-failure';
import { deriveRootId } from '../replicator/directory';
import { fileView, relateCopies, scanChain, seedHash } from './chainscan';
import type { Outcome } from './driver';

// ---------------------------------------------------------------------------------------------------------------------------------------------- the store, narrowly
/** The four things the import needs from the replicator and store (a thin adapter over them; the service owner provides it, tests provide it from the test controls). */
export interface ImportSink {
  /**
   * Find or create this device's version of (chat, nonce) and return its id. The id is DERIVED (deriveRootId from the set, the chat, this device and the nonce), so asking twice, or after a
   * restart, gives the same id and never a second version. Safe to call repeatedly.
   */
  ensure(chatId: string, runtime: RuntimeKind, nonce: Buffer): Promise<Buffer>;
  /** This device's own current head of one of its versions. */
  head(version: Buffer): Promise<{ lines: number; hash: string }>;
  /** The chain value after `n` lines of one of this device's versions, or null when it has fewer (the store's `hashAt`). */
  hashAt(version: Buffer, n: number): Promise<string | null>;
  /** Append whole lines after `expected` (the head just read). Throws when the head moved or the replicator is not ready; the import re-reads and tries again. */
  append(version: Buffer, lines: Buffer[], expected: { lines: number; hash: string }): Promise<{ lines: number; hash: string }>;
}

/** MUST stay equal to chat-feed.ts `nonceFor(chatId, 0)`: a test starts a real chat feed after an import and proves one version, not two. */
export const feedNonce0 = (chatId: string): Buffer => createHash('sha256').update('youcoded-mesh/v1/feed-nonce\0').update(chatId).update('\0' + 0).digest().subarray(0, 16);
/** A second version for a mirror copy that differs from the original; keyed by the mirror file's own relative path so it is the same on every run. */
const importNonce = (chatId: string, mirrorRel: string): Buffer => createHash('sha256').update('youcoded-mesh/v1/import-nonce\0').update(chatId).update('\0').update(mirrorRel).digest().subarray(0, 16);

// ---------------------------------------------------------------------------------------------------------------------------------------------- planning
type ImportKind = 'mirror-only' | 'mirror-longer' | 'differs';
interface ImportItem { chatId: string; runtime: RuntimeKind; kind: ImportKind; mirrorFile: string; mirrorRel: string; lines: number }
interface ImportPlan {
  items: ImportItem[];
  /** Chats the feed will copy from their original file (no action here). */
  fromOriginals: number;
  /** Mirror copies that need nothing (identical to, or shorter than, the original). */
  nothingToAdd: number;
  problems: string[];
}
interface ImportRoots {
  /** Chat folders as given to the chat feed: `<root>/<project>/<id>.jsonl`. */
  chatRoots: Array<{ runtime: RuntimeKind; dir: string }>;
  /** Today's sync: `<home>/YouCoded/Personal/Conversations`. Omit when the device has none. */
  oldSyncConversationsDir?: string;
  /** Names where the copies came from when it is not today's sync copy on this device (the one-time restore: `main`, `mesh-backup/<id>`): part of a second version's id, so copies from two branches never collide. */
  label?: string;
}
const PROVIDERS: Array<[string, RuntimeKind]> = [['claude', 'claude-code'], ['native', 'native']];

async function listJsonl(root: string, runtime: RuntimeKind, problems: string[]): Promise<Array<{ chatId: string; file: string; rel: string }>> {
  const out: Array<{ chatId: string; file: string; rel: string }> = [];
  let dirs: fs.Dirent[];
  try { dirs = await fsp.readdir(root, { withFileTypes: true }); }
  catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c !== 'ENOENT' && c !== 'ENOTDIR') problems.push(`could not list a chat folder (${c ?? 'error'})`); return out; }
  for (const d of dirs.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!d.isDirectory()) continue;
    let files: fs.Dirent[];
    try { files = await fsp.readdir(path.join(root, d.name), { withFileTypes: true }); }
    catch (e) { problems.push(`could not list a project folder (${(e as NodeJS.ErrnoException).code ?? 'error'})`); continue; }
    for (const f of files.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('.')) continue;   // a link or anything else is never followed (the chat feed's rule)
      out.push({ chatId: `${runtime}:${path.basename(f.name, '.jsonl')}`, file: path.join(root, d.name, f.name), rel: `${d.name}/${f.name}` });
    }
  }
  return out;
}

/** Decide, for every chat in today's sync copy, whether the Mesh already gets all of it from the original file. Reads only. */
export async function planImport(r: ImportRoots): Promise<ImportPlan> {
  const problems: string[] = [];
  const originals = new Map<string, string[]>();
  for (const root of r.chatRoots) for (const f of await listJsonl(root.dir, root.runtime, problems)) originals.set(f.chatId, [...(originals.get(f.chatId) ?? []), f.file]);
  const plan: ImportPlan = { items: [], fromOriginals: originals.size, nothingToAdd: 0, problems };
  if (!r.oldSyncConversationsDir) return plan;
  for (const [provider, runtime] of PROVIDERS) {
    for (const m of await listJsonl(path.join(r.oldSyncConversationsDir, provider, 'transcripts'), runtime, problems)) {
      const rel = `${r.label ? `${r.label}:` : ''}${provider}/transcripts/${m.rel}`;
      let mv; try { mv = await fileView(m.file, m.chatId); } catch (e) { problems.push(`could not read a today's-sync copy (${(e as NodeJS.ErrnoException).code ?? 'error'}): ${rel}`); continue; }
      if (mv.lines === 0) { plan.nothingToAdd++; continue; }
      const origs = originals.get(m.chatId) ?? [];
      if (origs.length === 0) { plan.items.push({ chatId: m.chatId, runtime, kind: 'mirror-only', mirrorFile: m.file, mirrorRel: rel, lines: mv.lines }); continue; }
      let anyLonger = false; let diverged = false;
      for (const o of origs) {
        let ov; try { ov = await fileView(o, m.chatId); } catch (e) { problems.push(`could not read an original chat file (${(e as NodeJS.ErrnoException).code ?? 'error'}): ${m.chatId}`); diverged = true; continue; }
        const rel2 = await relateCopies(ov, mv);
        if (rel2 === 'diverged') diverged = true; else if (rel2 === 'a-prefix-of-b') anyLonger = true;
      }
      // WHY `differs` wins over `longer`: if ANY original disagrees with the mirror, appending onto the feed's version could put lines the feed's own file does not have
      if (diverged) plan.items.push({ chatId: m.chatId, runtime, kind: 'differs', mirrorFile: m.file, mirrorRel: rel, lines: mv.lines });
      else if (anyLonger) plan.items.push({ chatId: m.chatId, runtime, kind: 'mirror-longer', mirrorFile: m.file, mirrorRel: rel, lines: mv.lines });
      else plan.nothingToAdd++;
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- running
const BATCH_BYTES = 8 * 1024 * 1024;

/** Stream a chat file once: skip `fromLine` whole lines (folding them into the chain), hand back that chain value FIRST (`short` when the file has fewer lines), then the rest in batches of whole lines. */
async function* linesFrom(file: string, chatId: string, fromLine: number, batchBytesMax: number): AsyncGenerator<{ skipHash: string } | { lines: Buffer[] }> {
  const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    let prev = seedHash(chatId); let n = 0; let carry: Buffer[] = []; let batch: Buffer[] = []; let batchBytes = 0;
    let skipped = fromLine === 0;
    if (skipped) yield { skipHash: hex(prev) };
    const buf = Buffer.allocUnsafe(1024 * 1024); let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);   // WHY a view: the buffer is reused, bytes past `bytesRead` are stale
      let start = 0; let nl: number;
      while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
        const piece = chunk.subarray(start, nl + 1);
        const line = carry.length ? Buffer.concat([...carry, piece]) : Buffer.from(piece);
        carry = []; start = nl + 1;
        if (n < fromLine) { prev = createHash('sha256').update(prev).update(line).digest(); n++; if (n === fromLine) { skipped = true; yield { skipHash: hex(prev) }; } continue; }
        n++; batch.push(line); batchBytes += line.length;
        if (batchBytes >= batchBytesMax) { yield { lines: batch }; batch = []; batchBytes = 0; }
      }
      if (start < bytesRead) carry.push(Buffer.from(chunk.subarray(start)));   // an unfinished last line is held and dropped at the end: never copied (the feed's rule)
    }
    if (!skipped) { yield { skipHash: 'short' }; return; }
    if (batch.length) yield { lines: batch };
  } finally { await fh.close(); }
}

type ChatResult = 'imported' | 'already-there' | 'conflict' | 'waiting';
export interface ImportReport {
  planned: number; imported: number; alreadyThere: number;
  /** Chats whose copy disagreed with what the store already held for the chat, so it was kept as a separate version (never merged, never dropped). */
  keptAsVersion: string[];
  conflicts: string[]; waiting: string[];
  /** Chats with a second file whose rows the chat feed did not copy (the chat itself is in the store); named once, never blocking. */
  withheld: string[];
  /** Chats still not copied after `abandonAfterMs`: named once, no longer blocking (they stay as local files and the chat feed keeps trying). */
  abandoned: string[];
  /** Chats whose copy in the store is complete (planned items finished; nothing waiting; no conflict). */
  complete: boolean;
}

async function importOne(sink: ImportSink, it: ImportItem, batchBytes: number): Promise<ChatResult> {
  const nonce = it.kind === 'differs' ? importNonce(it.chatId, it.mirrorRel) : feedNonce0(it.chatId);
  const version = await sink.ensure(it.chatId, it.runtime, nonce);
  let wrote = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const head = await sink.head(version);
    if (head.lines >= it.lines) {
      // the store holds at least this many lines: prove they ARE this file's lines (the same chain value at the same line), never assume. More than the mirror is fine
      // (the chat feed added the original's lines, of which the mirror is a prefix) as long as the mirror's lines are the start of it.
      const there = head.lines === it.lines ? head.hash : await sink.hashAt(version, it.lines);
      const mine = (await scanChain(it.mirrorFile, it.chatId, { stopAtLine: it.lines, stopEarly: true })).atStop;
      return there !== null && there === mine ? (wrote ? 'imported' : 'already-there') : 'conflict';
    }
    let cur = head; let sameStart = true;
    try {
      for await (const part of linesFrom(it.mirrorFile, it.chatId, head.lines, batchBytes)) {
        if ('skipHash' in part) { if (part.skipHash !== head.hash) { sameStart = false; break; } continue; }
        cur = await sink.append(version, part.lines, cur); wrote = true;
      }
    } catch (cause) {
      // WHY a retry and not a failure: the head moves under us when the chat feed (or the replicator waiting for a peer's head) is working on the same version; the next attempt re-reads it
      if (attempt === 4) { reportFailure({ what: 'copy one chat from today\'s sync into the Mesh (the import says it is not finished and is tried again)', cause, where: 'mesh.switchover.import' }); return 'waiting'; }
      continue;
    }
    if (!sameStart) return 'conflict';   // the store's lines are not the start of this file: two histories, kept apart, named
  }
  return 'waiting';
}

/** The progress note: a speed-up and a report, never the truth (the store is). */
interface Marker { v: 1; done: Record<string, number>; complete: boolean; /** when each still-uncopied chat was first seen so (ms) */ since?: Record<string, number>; /** chats already named as a problem (named once) */ told?: string[] }
const markerFile = (dir: string): string => path.join(dir, 'import.json');
async function loadMarker(dir: string): Promise<Marker> {
  const raw = await readFileIfExists(markerFile(dir));
  if (raw) { try { const m = JSON.parse(raw.toString('utf8')) as Marker; if (m?.v === 1 && m.done && typeof m.done === 'object') return m; } catch (cause) { reportFailure({ what: 'read the import progress note (the import checks every chat again; nothing is lost)', cause, where: 'mesh.switchover.import' }); } }
  return { v: 1, done: {}, complete: false };
}

/** How long a chat may stay uncopied before the import stops waiting for it (it is named once and the switch finishes). */
const ABANDON_AFTER_MS = 30 * 60_000;

export interface ImportOptions {
  sink: ImportSink;
  roots: ImportRoots;
  /** Lines are appended in batches of about this many bytes (default 8 MiB; tests use a few hundred to cut an import in many pieces). */
  batchBytes?: number;
  /** A folder for the progress note (the switch-over folder, outside the store). */
  markerDir: string;
  /** Called once per chat taken in here, after its lines are in the store: the service writes the chat's claim and summary (the same call the chat feed makes). A throw is reported and counts as "not finished". */
  onChatImported?: (c: { chatId: string; runtime: RuntimeKind; path: string; head: { lines: number; hash: string } }) => Promise<void>;
  /** Make the chat feed look at every chat file now and wait until it has copied them (service: `chatFeedPoke`). Done BEFORE the check that originals are all in. */
  drainFeed?: () => Promise<void>;
  /** The Mesh's own view of this device's chats, to prove every original file's chat is in the store. */
  mineByChat?: () => Promise<Map<string, Array<{ lines: number; hash: string }>>>;
  /** A phase that never completes must not be possible: a chat still not copied after this long is named (reportFailure) and stops blocking. Unset = it blocks for ever (the restore lane). */
  abandonAfterMs?: number;
}

/** Run (or finish) the one-time import. Safe to run again at any point. */
export async function runImport(o: ImportOptions): Promise<ImportReport> {
  const marker = await loadMarker(o.markerDir);
  const plan = await planImport(o.roots);
  const rep: ImportReport = { planned: plan.items.length, imported: 0, alreadyThere: 0, keptAsVersion: [], conflicts: [], waiting: [], withheld: [], abandoned: [], complete: false };
  for (const planned of plan.items) {
    // WHY a disagreement becomes a second version instead of a stuck import: "different: keep both as versions" (design 7.3). The store's history stays as it is, the other copy is kept
    // beside it under its own derived id, and nothing is merged or dropped. Only a copy that cannot be kept even that way is a conflict.
    let it = planned; let fell = false; let r = await importOne(o.sink, it, o.batchBytes ?? BATCH_BYTES);
    if (r === 'conflict' && it.kind !== 'differs') { it = { ...planned, kind: 'differs' }; fell = true; r = await importOne(o.sink, it, o.batchBytes ?? BATCH_BYTES); }
    const key = `${planned.chatId}|${planned.kind}|${planned.mirrorRel}`;
    if (fell && (r === 'imported' || r === 'already-there')) rep.keptAsVersion.push(it.chatId);
    if (r === 'imported') rep.imported++; else if (r === 'already-there') rep.alreadyThere++; else if (r === 'conflict') rep.conflicts.push(it.chatId); else rep.waiting.push(it.chatId);
    if (r === 'imported' || r === 'already-there') {
      if (o.onChatImported && marker.done[key] !== it.lines) {
        try { const head = await o.sink.head(await o.sink.ensure(it.chatId, it.runtime, it.kind === 'differs' ? importNonce(it.chatId, it.mirrorRel) : feedNonce0(it.chatId))); await o.onChatImported({ chatId: it.chatId, runtime: it.runtime, path: it.mirrorFile, head }); }
        catch (cause) { reportFailure({ what: 'record an imported chat in the control log (the import is tried again)', cause, where: 'mesh.switchover.import' }); rep.waiting.push(it.chatId); continue; }
      }
      marker.done[key] = it.lines;
      await writeFileDurable(markerFile(o.markerDir), Buffer.from(JSON.stringify(marker)));
    }
  }
  // the chats that have an original file are the chat feed's: wait for it, then prove each is in the store
  if (o.drainFeed) await o.drainFeed();
  if (o.mineByChat) {
    const mine = await o.mineByChat();
    for (const root of o.roots.chatRoots) for (const f of await listJsonl(root.dir, root.runtime, [])) {
      const fp = await scanChain(f.file, f.chatId);
      const heads = mine.get(f.chatId) ?? [];
      // a chat with no whole line yet has nothing to copy; otherwise some version of mine must hold exactly these lines, or more (the import extended it from today's sync copy)
      if (fp.lines > 0 && !heads.some((h) => (h.lines === fp.lines && h.hash === fp.hash) || h.lines > fp.lines)) {
        // WHY (live run 10: a phase stuck at importing for ever): a chat that exists as TWO files is in the store through one of them; the other file's rows are what the chat feed already named as withheld. That is a named
        // problem for that file, not a reason to hold the whole switch.
        if (o.abandonAfterMs !== undefined && heads.length > 0) { if (!rep.withheld.includes(f.chatId)) rep.withheld.push(f.chatId); } else rep.waiting.push(f.chatId);
      }
    }
  }
  // WHY a limit on waiting (same run): a chat that cannot be copied at all (unreadable, over the size cap) must not keep the phase from ever finishing. After `abandonAfter` runs it is named once and let go; the chat file stays where it is, nothing is deleted, and the chat feed keeps trying on its own.
  marker.since ??= {}; marker.told ??= [];
  const unfinished = [...new Set([...rep.waiting, ...rep.conflicts])];
  const nowMs = Date.now();
  for (const id of Object.keys(marker.since)) if (!unfinished.includes(id)) delete marker.since[id];
  for (const id of unfinished) marker.since[id] ??= nowMs;
  if (o.abandonAfterMs !== undefined) {
    for (const id of unfinished.filter((i) => nowMs - (marker.since![i] ?? nowMs) >= o.abandonAfterMs!)) rep.abandoned.push(id);
    rep.waiting = rep.waiting.filter((i) => !rep.abandoned.includes(i)); rep.conflicts = rep.conflicts.filter((i) => !rep.abandoned.includes(i));
    // named once per chat, in ONE report for all that are new (a big first copy must not raise one note per chat)
    const fresh = [...rep.abandoned, ...rep.withheld].filter((id) => !marker.told!.includes(id));
    if (fresh.length > 0) { marker.told.push(...fresh); reportFailure({ what: 'copy some chats into the Mesh (they stay on this device only; the chat feed keeps trying, and a chat file that exists twice has only one copy sent)', where: 'mesh.switchover.import' }); }
  }
  rep.complete = rep.conflicts.length === 0 && rep.waiting.length === 0;
  marker.complete = rep.complete;
  await writeFileDurable(markerFile(o.markerDir), Buffer.from(JSON.stringify(marker)));
  return rep;
}

/** The action for `SwitchEffects.run('run-import')`. A conflict or an unfinished chat is NAMED (never silent) and keeps the device in the `importing` phase until it is settled or retried. */
export async function importOutcome(o: ImportOptions): Promise<Outcome> {
  const r = await runImport({ abandonAfterMs: ABANDON_AFTER_MS, ...o });
  if (r.complete) return { ok: true };
  // a conflict here means a copy that could not even be kept as a second version: named, and the import is not called finished
  return { ok: false, reason: `${r.conflicts.length} chats differ from today's sync copy and ${r.waiting.length} are not copied yet` };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- adapters over the real replicator
/** The parts of the replicator and the store the import uses (the same narrow shape the chat feed uses, so the service hands the same two objects to both). */
interface SinkReplicator {
  describe(wire: Buffer): { chatId: string; writer: Buffer } | null;
  versions(): Buffer[];
  createVersion(d: { version: Buffer; chatId: string; runtime: RuntimeKind; parent: null; forkLine: null; forkHash: null; token: null; nonce: Buffer }): Promise<void>;
  appendLocal(wire: Buffer, lines: Buffer[], expected: { lines: number; hash: string }): Promise<{ lines: number; hash: string; result: 'saved' | 'already-saved' | 'durable-not-recorded' }>;
  localId(wire: Buffer): Promise<Buffer>;
}
interface SinkStore { head(v: Buffer): Promise<{ lines: number; hash: string }>; hashAt(v: Buffer, segment: number, n: number): Promise<string | null> }

export function importSinkFromReplicator(d: { rep: SinkReplicator; store: SinkStore; setId: Buffer; self: Buffer }): ImportSink {
  const local = (v: Buffer): Promise<Buffer> => d.rep.localId(v);
  return {
    async ensure(chatId, runtime, nonce) {
      const version = deriveRootId(d.setId, chatId, d.self, nonce);
      if (d.rep.describe(version) === null) await d.rep.createVersion({ version, chatId, runtime, parent: null, forkLine: null, forkHash: null, token: null, nonce });
      return version;
    },
    head: async (v) => d.store.head(await local(v)),
    hashAt: async (v, n) => d.store.hashAt(await local(v), 0, n),
    async append(v, lines, expected) {
      const r = await d.rep.appendLocal(v, lines, expected);
      // the lines are in the store but the device's own record of them could not be written yet: not finished, tried again (the chat feed treats it the same way)
      if (r.result === 'durable-not-recorded') throw new Error('waiting: the lines are saved; the device\'s own record of them could not be written yet');
      return { lines: r.lines, hash: r.hash };
    },
  };
}

/** This device's own versions by chat id, with their heads (for the "every original file's chat is in the store" check). */
export function mineByChatFromReplicator(d: { rep: SinkReplicator; store: SinkStore; self: Buffer }): () => Promise<Map<string, Array<{ lines: number; hash: string }>>> {
  return async () => {
    const out = new Map<string, Array<{ lines: number; hash: string }>>();
    for (const v of d.rep.versions()) {
      const desc = d.rep.describe(v);
      if (!desc || !desc.writer.equals(d.self)) continue;
      out.set(desc.chatId, [...(out.get(desc.chatId) ?? []), await d.store.head(await d.rep.localId(v))]);
    }
    return out;
  };
}
