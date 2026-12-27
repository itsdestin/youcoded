import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { chatsearchDir } from './index-store';
import {
  NOTE_MAX_CHARS, OUTBOX_FORMAT_VERSION, parseOutboxRequest, appendNoteText, hasDatedLine,
  type OutboxRequest, type OutboxReceipt, type ReceiptResult, type OutboxTarget,
} from './outbox-format';
import { getConversationStore, noteFlagChanged, noteSessionNote, emitConversationMetaChanged } from '../conversations/service';
import { getTagRegistry } from '../conversations/tag-registry-service';
import { tagFlagKey, DEFAULT_TAG_COLOR } from '../../shared/tags';
import { log } from '../logger';
import { atomicWrite } from '../atomic-write';

const POLL_MS = 5_000;
const RECEIPT_TTL_MS = 24 * 3600_000;
const PROCESSING_STALE_MS = 10 * 60_000;
// A request for another store is left for its owner; after this long nobody will claim it, yet the CLI said
// "Queued", so it gets an error receipt. Longer than a weekend with the laptop off.
const FOREIGN_STORE_TTL_DAYS = 3;
const FOREIGN_STORE_TTL_MS = FOREIGN_STORE_TTL_DAYS * 24 * 3600_000;
type Store = NonNullable<ReturnType<typeof getConversationStore>>;
const STORE_DOWN = 'conversation storage is not available right now — try again with YouCoded open';

export function outboxDir(homeRoot: string): string { return path.join(chatsearchDir(homeRoot), 'outbox'); }

/** The drainer changes flags, notes and tags outside any window's handler, so it must tell every window and phone. */
export interface OutboxBroadcast {
  /** Same push the IPC flag/note handlers fire. */
  sessionMeta(sessionId: string, payload: { flag: string; value: boolean } | { note: string } | { title: string }): void;
  /** Same push the TAGS_CREATE handler fires. */
  tagsChanged(): void;
}
export interface ApplyDeps { appVersion: string; today: () => string; broadcast: OutboxBroadcast }
export interface DrainOpts extends ApplyDeps {
  homeRoot: string; storeRoot: string; isDevInstance: boolean; devOverride?: boolean;
}

async function applyFlag(store: Store, t: OutboxTarget, flagKey: string, value: boolean, broadcast: OutboxBroadcast): Promise<ReceiptResult> {
  const rec = await store.get(t.provider, t.id);
  if (!rec) return { ...t, op: 'flag', status: 'not-found' };
  const current = rec.flags?.[flagKey]?.value === true;
  if (current === value) return { ...t, op: 'flag', status: 'already' };
  // The target's provider picks the on-disk store. Antigravity ids are found too: the write probes store-owned
  // buckets before its Claude fallback.
  const res = await noteFlagChanged(t.id, flagKey, value, t.provider === 'native');
  if (!res.ok) return { ...t, op: 'flag', status: 'error', error: res.error ? `Could not save: ${res.error}` : 'Could not save — conversation storage is not available on this device.' };
  broadcast.sessionMeta(t.id, { flag: flagKey, value });
  return { ...t, op: 'flag', status: 'applied' };
}

export async function applyOutboxRequest(req: OutboxRequest, deps: ApplyDeps): Promise<OutboxReceipt> {
  const results: ReceiptResult[] = [];
  const createdTags: Array<{ id: string; label: string }> = [];
  const receipt = (): OutboxReceipt => ({ v: OUTBOX_FORMAT_VERSION, id: req.id, appliedAt: new Date().toISOString(), appVersion: deps.appVersion, results, createdTags });
  const store = getConversationStore();
  // error, not not-found: the store is null only during startup or quit.
  if (!store) {
    for (const op of req.ops) for (const t of op.targets) results.push({ ...t, op: op.op, status: 'error', error: STORE_DOWN });
    return receipt();
  }

  for (const op of req.ops) {
    if (op.op === 'flag') {
      for (const t of op.targets) results.push(await applyFlag(store, t, op.flag, op.value, deps.broadcast));
    } else if (op.op === 'note') {
      for (const t of op.targets) {
        const rec = await store.get(t.provider, t.id);
        if (!rec) { results.push({ ...t, op: 'note', status: 'not-found' }); continue; }
        if (op.mode === 'append' && hasDatedLine(rec.note ?? '', op.text)) { results.push({ ...t, op: 'note', status: 'already' }); continue; }
        const next = op.mode === 'set' ? op.text : appendNoteText(rec.note ?? '', deps.today(), op.text);
        if (next.length > NOTE_MAX_CHARS) { results.push({ ...t, op: 'note', status: 'refused', error: `note would exceed ${NOTE_MAX_CHARS} characters (${next.length})` }); continue; }
        if (next === (rec.note ?? '')) { results.push({ ...t, op: 'note', status: 'already' }); continue; }
        // Same store pick as the flag path.
        const res = await noteSessionNote(t.id, next, t.provider === 'native');
        if (!res.ok) { results.push({ ...t, op: 'note', status: 'error', error: res.error ? `Could not save: ${res.error}` : 'Could not save — conversation storage is not available on this device.' }); continue; }
        deps.broadcast.sessionMeta(t.id, { note: next });
        results.push({ ...t, op: 'note', status: 'applied' });
      }
    } else if (op.op === 'tag') {
      const reg = getTagRegistry();
      if (!reg) { for (const t of op.targets) results.push({ ...t, op: 'tag', status: 'error', error: 'tag registry unavailable' }); continue; }
      const all = (await reg.list()).filter((x) => !x.archived);
      const byLabel = new Map(all.map((x) => [x.label.toLowerCase(), x]));
      const resolve = async (label: string, allowCreate: boolean) => {
        const hit = byLabel.get(label.toLowerCase());
        if (hit) return hit;
        if (!allowCreate) return null;
        const made = await reg.create(label, DEFAULT_TAG_COLOR);
        byLabel.set(label.toLowerCase(), made); createdTags.push({ id: made.id, label: made.label });
        return made;
      };
      // Resolve before touching any target: partial application is worse than none.
      const adds = []; const removes = []; let refused: string | null = null;
      // Never create while validating, or a later refusal leaves a stray empty tag.
      const toCreate: string[] = [];
      for (const l of op.add) { const r = await resolve(l, false); if (r) { adds.push(r); continue; } if (!op.create) { refused = l; break; } toCreate.push(l); }
      if (!refused) for (const l of op.remove) { const r = await resolve(l, false); if (!r) { refused = l; break; } removes.push(r); }
      if (!refused) for (const l of toCreate) { const r = await resolve(l, true); if (r) adds.push(r); }
      if (refused) {
        const existing = all.map((x) => x.label).sort().join(', ') || '(none)';
        for (const t of op.targets) results.push({ ...t, op: 'tag', status: 'refused', error: `unknown tag "${refused}" — existing tags: ${existing}` });
        continue;
      }
      for (const t of op.targets) {
        let worst: ReceiptResult | null = null; let applied = false;
        for (const [tag, value] of [...adds.map((a) => [a, true] as const), ...removes.map((r) => [r, false] as const)]) {
          const r = await applyFlag(store, t, tagFlagKey(tag.id), value, deps.broadcast);
          if (r.status === 'applied') applied = true;
          if (r.status === 'not-found' || r.status === 'error') { worst = { ...r, op: 'tag' }; break; }
        }
        results.push(worst ?? { ...t, op: 'tag', status: applied ? 'applied' : 'already' });
      }
    }
  }
  if (results.some((r) => r.status === 'applied')) emitConversationMetaChanged();
  // reg.create() bypasses the TAGS_CREATE handler, so broadcast here or new tags stay invisible until restart.
  if (createdTags.length > 0) deps.broadcast.tagsChanged();
  return receipt();
}

// Log each stuck request once: the 5 s poll would otherwise push everything else out of the trimmed log.
const foreignStoreLogged = new Set<string>();

function recoverStaleProcessing(dir: string): void {
  const proc = path.join(dir, 'processing');
  let names: string[] = [];
  try { names = fs.readdirSync(proc); } catch { return; }
  for (const n of names) {
    const p = path.join(proc, n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > PROCESSING_STALE_MS) fs.renameSync(p, path.join(dir, n));
    } catch { /* another instance got there first */ }
  }
}

function sweepReceipts(dir: string): void {
  const done = path.join(dir, 'done');
  let names: string[] = [];
  try { names = fs.readdirSync(done); } catch { return; }
  for (const n of names) {
    const p = path.join(done, n);
    try { if (Date.now() - fs.statSync(p).mtimeMs > RECEIPT_TTL_MS) fs.unlinkSync(p); } catch { /* best effort */ }
  }
}

// A CLI killed between write and rename leaves '<uuid>.json.tmp-<pid>' behind. No receipt: there is no request.
function sweepStaleTmpFiles(dir: string): void {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.includes('.tmp-')) continue; // 'processing'/'done' subdirs and real requests never match
    const p = path.join(dir, n);
    try { if (Date.now() - fs.statSync(p).mtimeMs > FOREIGN_STORE_TTL_MS) fs.unlinkSync(p); } catch { /* best effort */ }
  }
}

/** Housekeeping, separate from the drain so an empty queue costs no extra listings. */
export function sweepOutbox(homeRoot: string): void {
  const dir = outboxDir(homeRoot);
  if (!fs.existsSync(dir)) return;
  recoverStaleProcessing(dir);
  sweepReceipts(dir);
  sweepStaleTmpFiles(dir);
}

/** One pass over the outbox. Returns how many requests this instance handled. */
export async function drainOutboxOnce(opts: DrainOpts): Promise<number> {
  if (opts.isDevInstance && !opts.devOverride) return 0;
  const dir = outboxDir(opts.homeRoot);
  if (!fs.existsSync(dir)) return 0;
  let handled = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue; // the CLI's temp files end in .tmp-<pid>, so they never match
    const src = path.join(dir, name);
    let raw: string;
    try { raw = fs.readFileSync(src, 'utf8'); } catch { continue; }
    const parsed = parseOutboxRequest(raw);
    // Check storeRoot BEFORE claiming: another store's request must stay visible to its owner until it expires.
    if (parsed.ok && parsed.req.storeRoot !== opts.storeRoot) {
      let mtimeMs = Date.now();
      try { mtimeMs = fs.statSync(src).mtimeMs; } catch { /* vanished between readdir and stat; treat as fresh */ }
      if (Date.now() - mtimeMs > FOREIGN_STORE_TTL_MS) {
        // Name both stores' facts, not a guessed cause: the user was told it was pending.
        const id = name.replace(/\.json$/, '');
        const receipt: OutboxReceipt = {
          v: OUTBOX_FORMAT_VERSION, id, appliedAt: new Date().toISOString(), appVersion: opts.appVersion, results: [], createdTags: [],
          error: `request was addressed to a different conversation store (${parsed.req.storeRoot}) than this device's current store, and sat unclaimed for over ${FOREIGN_STORE_TTL_DAYS} days — it will not be applied`,
        };
        try { await atomicWrite(path.join(dir, 'done', `${id}.ack.json`), JSON.stringify(receipt, null, 2)); } catch { /* best effort */ }
        try { fs.unlinkSync(src); } catch { /* already gone */ }
        foreignStoreLogged.delete(name);
        continue;
      }
      if (!foreignStoreLogged.has(name)) {
        foreignStoreLogged.add(name);
        log('INFO', 'chatsearch-outbox', 'request for another store left in place', { id: parsed.req.id, storeRoot: parsed.req.storeRoot });
      }
      continue;
    }
    const claimed = path.join(dir, 'processing', name);
    fs.mkdirSync(path.dirname(claimed), { recursive: true });
    try { fs.renameSync(src, claimed); } catch { continue; } // lost the race
    // rename() keeps the mtime: without re-stamping, a request queued while closed looks stale at once and a
    // second instance would apply it again mid-apply.
    try { const now = new Date(); fs.utimesSync(claimed, now, now); } catch { /* best effort */ }
    const id = name.replace(/\.json$/, '');
    let receipt: OutboxReceipt;
    if (!parsed.ok) {
      receipt = { v: OUTBOX_FORMAT_VERSION, id, appliedAt: new Date().toISOString(), appVersion: opts.appVersion, results: [], createdTags: [], error: parsed.error };
    } else {
      try { receipt = await applyOutboxRequest(parsed.req, opts); }
      catch (e: any) {
        receipt = { v: OUTBOX_FORMAT_VERSION, id, appliedAt: new Date().toISOString(), appVersion: opts.appVersion, results: [], createdTags: [], error: `apply failed — ${e?.message ?? String(e)}` };
      }
    }
    await atomicWrite(path.join(dir, 'done', `${id}.ack.json`), JSON.stringify(receipt, null, 2));
    try { fs.unlinkSync(claimed); } catch { /* already gone */ }
    handled++;
  }
  return handled;
}

// ---- lifecycle -------------------------------------------------------------
let watcher: fs.FSWatcher | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let storeWaitTimer: NodeJS.Timeout | null = null;
let running = false;
let rerun = false;
const SWEEP_MS = 60 * 60_000;
// How many 1 s tries the start-up drain waits for the conversation store.
const STORE_WAIT_TRIES = 120;

// Exported for tests: a dev instance wrongly draining would rewrite the user's real conversation metadata.
let doorBroadcast: OutboxBroadcast | null = null;
// Only reachable in tests.
const NO_BROADCAST: OutboxBroadcast = { sessionMeta: () => {}, tagsChanged: () => {} };

export function liveOpts(): DrainOpts | null {
  const store = getConversationStore();
  if (!store) return null;
  return {
    broadcast: doorBroadcast ?? NO_BROADCAST,
    homeRoot: os.homedir(), storeRoot: store.root(),
    isDevInstance: !!process.env.YOUCODED_PROFILE, devOverride: process.env.YOUCODED_CHATSEARCH_OUTBOX === '1',
    appVersion: app?.getVersion?.() ?? 'dev', today: () => new Date().toISOString().slice(0, 10),
  };
}

export async function drainSerialized(): Promise<void> {
  if (running) { rerun = true; return; }
  running = true;
  try {
    do {
      rerun = false;
      // Caught per pass: a failed one must not drop a request that arrived while it ran.
      try { const o = liveOpts(); if (o) await drainOutboxOnce(o); }
      catch (e: any) { log('WARN', 'chatsearch-outbox', 'drain failed', { error: e?.message ?? String(e) }); }
    } while (rerun);
  } finally { running = false; }
}

function startPoll(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => { void drainSerialized(); }, POLL_MS); pollTimer.unref?.();
}

/** startOutboxDrain() runs before the conversation store is up: wait for it, so requests queued while closed apply. */
function drainWhenStoreReady(triesLeft: number): void {
  storeWaitTimer = null;
  if (liveOpts()) { void drainSerialized(); return; }
  if (triesLeft <= 0) return; // the store never came up; the watch still drains new requests
  storeWaitTimer = setTimeout(() => drainWhenStoreReady(triesLeft - 1), 1000);
  storeWaitTimer.unref?.();
}

/** Tell every window and phone that a chat's note or a flag changed because of another device (the Mesh), the same way one saved here is announced. No-op before the app's windows exist. */
export function announceMetaChange(sessionId: string, change: { note: string } | { flag: string; value: boolean } | { title: string }): void { doorBroadcast?.sessionMeta(sessionId, change); }

export function startOutboxDrain(broadcast: OutboxBroadcast): void {
  stopOutboxDrain();
  doorBroadcast = broadcast;
  const home = os.homedir();
  const dir = outboxDir(home);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* drain will no-op */ }
  let watching = false;
  try {
    watcher = fs.watch(dir, () => { void drainSerialized(); });
    watcher.on('error', () => { watcher?.close(); watcher = null; startPoll(); });
    watching = true;
  } catch { watcher = null; }
  // Windows drops directory notifications, so only it polls beside a healthy watch.
  if (!watching || process.platform === 'win32') startPoll();
  // Hourly tick also drains, in case the store outlasted the start-up wait.
  sweepOutbox(home);
  sweepTimer = setInterval(() => { sweepOutbox(home); void drainSerialized(); }, SWEEP_MS); sweepTimer.unref?.();
  drainWhenStoreReady(STORE_WAIT_TRIES);
}

export function stopOutboxDrain(): void {
  doorBroadcast = null;
  watcher?.close(); watcher = null;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  if (storeWaitTimer) { clearTimeout(storeWaitTimer); storeWaitTimer = null; }
  foreignStoreLogged.clear();
}
