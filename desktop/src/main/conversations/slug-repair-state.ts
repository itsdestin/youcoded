// Diverged chats: how two copies of one transcript are compared, and the held list that keeps the
// size-gated mirrors from overwriting either one. A leaf module, so service.ts, reconciler.ts and
// slug-repair.ts can all import it without a cycle.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { log } from '../logger';
import type { ConversationStore } from './conversation-store';
import type { ConversationRecord } from './store-core';

export interface SurfacedFork {
  id: string;
  paths: string[]; // the copies the hold protects
}
export interface RepairState {
  v: 1;
  surfacedForks: SurfacedFork[];
}

export function defaultStateFile(homeDir: string = os.homedir()): string {
  // WHY the env override: a test-only seam, so tests never read the real machine's held list.
  if (process.env.YOUCODED_SLUG_REPAIR_STATE) return process.env.YOUCODED_SLUG_REPAIR_STATE;
  return path.join(homeDir, '.youcoded', 'slug-repair-state.json');
}

// An older state file holds bare id strings; anything unrecognised is dropped rather than guessed at.
function normalizeSurfacedFork(entry: unknown): SurfacedFork | null {
  if (typeof entry === 'string') return { id: entry, paths: [] };
  const e = entry as { id?: unknown; paths?: unknown } | null;
  if (typeof e?.id !== 'string') return null;
  return { id: e.id, paths: Array.isArray(e.paths) ? e.paths.filter((p): p is string => typeof p === 'string') : [] };
}

/** A missing or corrupt state file reads as nothing held. */
export function readState(stateFile: string = defaultStateFile()): RepairState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { surfacedForks?: unknown };
    const list = Array.isArray(raw.surfacedForks) ? raw.surfacedForks : [];
    return { v: 1, surfacedForks: list.map(normalizeSurfacedFork).filter((f): f is SurfacedFork => f !== null) };
  } catch {
    return { v: 1, surfacedForks: [] };
  }
}

export function writeState(state: RepairState, stateFile: string = defaultStateFile()): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state));
}

/** WHY: the mirrors are grow-only BY SIZE, and for a diverged chat larger is not a superset, so a held
 *  id is frozen in both directions. A hold ends once one of its recorded copies is gone from disk. */
export function heldForkIds(stateFile?: string): Set<string> {
  const held = readState(stateFile).surfacedForks.filter((f) => f.paths.every((p) => fs.existsSync(p)));
  return new Set(held.map((f) => f.id));
}

/** Adds (or refreshes) a hold, then leaves a note on the chat if it has none. The hold is written
 *  first: a failing note must never cost the protection. */
export async function holdDivergedChat(
  store: ConversationStore, id: string, paths: string[], stateFile?: string,
): Promise<void> {
  log('WARN', 'Conversations', 'diverged copies left on disk — user decision required', { sessionId: id, paths });
  try {
    const state = readState(stateFile);
    state.surfacedForks = [...state.surfacedForks.filter((f) => f.id !== id), { id, paths }];
    writeState(state, stateFile);
  } catch (e) { log('WARN', 'Conversations', 'held list not written', { sessionId: id, error: String(e) }); }
  try {
    const rec = await store.get('claude', id);
    if (rec && !rec.note) {
      await store.setNote('claude', id, 'Repair notice: this conversation has two diverged copies on disk. Both were preserved.');
    }
  } catch (e) { log('WARN', 'Conversations', 'fork note not written', { sessionId: id, error: String(e) }); }
}

// uuid -> md5 of that message's raw line. Raw bytes on purpose: transcripts are append-only, so the
// same uuid with different bytes means a truncated or corrupted line.
async function messageHashes(filePath: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let raw = '';
  try { raw = await fs.promises.readFile(filePath, 'utf8'); }
  catch { return out; } // benign: an unreadable copy has no messages, so it compares as a subset
  for (const line of raw.split('\n')) {
    if (!line.includes('"uuid"')) continue;
    try {
      const u = (JSON.parse(line) as { uuid?: unknown }).uuid;
      if (typeof u === 'string') out.set(u, crypto.createHash('md5').update(line).digest('hex'));
    } catch { /* corrupt line — skip */ }
  }
  return out;
}

/** wrongCopy is the stray; correctCopy is where the chat belongs. A shared message with different
 *  bytes is a fork, so a person decides rather than the copy with the intact line being dropped. */
export async function classifyPair(wrongCopy: string, correctCopy: string):
  Promise<'identical' | 'wrong-is-subset' | 'wrong-is-superset' | 'fork'> {
  try { if ((await fs.promises.readFile(wrongCopy)).equals(await fs.promises.readFile(correctCopy))) return 'identical'; }
  catch { /* benign: one is unreadable — the message comparison below decides */ }
  const w = await messageHashes(wrongCopy);
  const c = await messageHashes(correctCopy);
  let wrongOnly = 0;
  for (const [u, h] of w) {
    const other = c.get(u);
    if (other === undefined) wrongOnly++;
    else if (other !== h) return 'fork';
  }
  if (wrongOnly === 0) return 'wrong-is-subset';
  return [...c.keys()].every((u) => w.has(u)) ? 'wrong-is-superset' : 'fork';
}

/** The one hold test for a misfiled record (wrong project name, or no location): does a synced copy
 *  under either name differ from the local transcript? Holds the chat and returns true if so. Asked by
 *  the scan before it corrects a record, and by the download sync before it writes the transcript,
 *  because neither is guaranteed to run first. `folderName` is the folder the transcript sits under. */
export async function holdIfMisfiledAndDiverged(
  store: ConversationStore, spaceRoot: string, rec: ConversationRecord, localFile: string, folderName: string,
): Promise<boolean> {
  if (rec.provider !== 'claude' || !rec.projectName) return false;
  if (rec.originalPath && rec.projectName === folderName) return false;
  try { await fs.promises.access(localFile); } catch { return false; } // benign: nothing here to overwrite
  const copies: string[] = [];
  let forked = false;
  const named = [rec.projectName, folderName].map((n) => `claude/transcripts/${n}/${rec.id}.jsonl`);
  for (const ref of new Set([rec.transcriptRef, ...named].filter(Boolean))) { // transcriptRef: what a download copies
    const copy = path.join(spaceRoot, ref);
    try { await fs.promises.access(copy); } catch { continue; } // benign: no copy under this name
    copies.push(copy);
    if (await classifyPair(copy, localFile) === 'fork') forked = true;
  }
  if (forked) await holdDivergedChat(store, rec.id, [localFile, ...copies]);
  return forked;
}
