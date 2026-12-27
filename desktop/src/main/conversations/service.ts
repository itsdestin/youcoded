// desktop/src/main/conversations/service.ts
// Composition root and module singleton for the Conversation Store: live transcript-event intake,
// title/flag write-through, the reconciler, and materialize-on-synced.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createConversationStore, ConversationStore } from './conversation-store';
import { createNamingStore, NamingStore } from './naming-store';
import { NamingRecord, effectiveName, isManuallyNamed, normalizeManualName } from './naming-core';
import { log } from '../logger';
import { AgyStore } from '../agy/store';
import { NativeHome } from '../native-home';
import type { ConversationRecord, PortableModelRef } from './store-core';
import { mirrorIn, materializeOut } from './transcript-mirror';
import { isOldChatSyncOff } from './old-sync-flag';
import { publishHandoffTranscript, importHandoffTranscript, type Publication, type FreshnessCheck } from './handoff-transcript';
import type { TransferContext } from './handoff-receipt';
import { reconcile } from './reconciler';
// From the leaf module: ./slug-repair imports this file, so importing it here would cycle.
import { heldForkIds } from './slug-repair-state';
import { laneMatches } from './lane-guards';
import { containedTranscriptPath } from './transcript-path';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';
import { onSyncSpacesEvent, syncSpacesSyncNow, syncSpacesSyncNowAwaited, getManagedRoots } from '../sync-spaces/service';
import { readFolders } from '../saved-folders';
import { resolveLocalProject } from './resolve-local-project';
import { mapLimit } from '../map-limit';
import { perfMark } from '../perf-marks';
import type { TranscriptEvent, SessionProvider } from '../../shared/types';
import { PROVIDER_CAPS, isSessionProvider } from '../../shared/session-capabilities';
import type { SpaceSyncEvent } from '../sync-spaces/types';

const ACTIVITY_DEBOUNCE_MS = 5_000;
const RECONCILE_INTERVAL_MS = 30 * 60_000; // the startup scan is the load-bearing one
// session-exit fires before CC finishes flushing: two equal sizes this far apart mean it is done.
const QUIESCE_PROBE_MS = 750;   // gap between size probes
export const QUIESCE_MAX_MS = 6_000;   // give up waiting and skip this round
// How long flushSessionToSpace waits for the final turn's push. takeover.ts's poll budget must
// exceed QUIESCE_MAX_MS + this, or a healthy handoff trips the force dialog: change them together.
export const HANDOFF_SYNC_TIMEOUT_MS = 15_000;

interface SessionCtx {
  cwd: string;
  // The session runtime, not the model provider, hence `sessionProvider` throughout this module.
  provider: SessionProvider;
  // From noteModelUsed before a record exists; rides the next transcript upsert, never seeds one.
  pendingModelRef?: PortableModelRef;
}

let store: ConversationStore | null = null;
// Name ownership is a separate store (see naming-store.ts).
let namingStore: NamingStore | null = null;
// WHY: IPC meta handlers are live before the store starts, so writes made while 'starting' are
// buffered and flushed in arrival order, answering honestly once it is ready or unavailable.
export type MetaWriteResult = { ok: boolean; /** Why the write itself failed; absent = there is no store. */ error?: string };
let storePhase: 'starting' | 'ready' | 'unavailable' = 'starting';
const pendingMetaWrites: Array<{ run: () => Promise<void>; resolve: (r: MetaWriteResult) => void }> = [];

function writeFailed(e: unknown): { ok: false; error: string } {
  const error = e instanceof Error ? e.message : String(e);
  log('WARN', 'ConversationStore', 'save failed', { error });
  return { ok: false, error };
}

async function metaWrite(run: () => Promise<void>): Promise<MetaWriteResult> {
  if (storePhase === 'ready') {
    try { await run(); return { ok: true }; } catch (e) { return writeFailed(e); }
  }
  if (storePhase === 'unavailable') return { ok: false };
  return new Promise((resolve) => pendingMetaWrites.push({ run, resolve }));
}

// Resolve queued writes in arrival order, so boot-window writes never hang.
async function settlePendingMetaWrites(): Promise<void> {
  const drained = pendingMetaWrites.splice(0);
  for (const w of drained) {
    if (storePhase !== 'ready') { w.resolve({ ok: false }); continue; }
    try { await w.run(); w.resolve({ ok: true }); } catch (e) { w.resolve(writeFailed(e)); }
  }
}
let projectsDir = '';
let topicsDir = '';
// Test-only override of the ~/.youcoded parent.
let nativeHomeRootOpt: string | undefined;
let device = '';
let unsubscribe: (() => void) | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
// While paused (slug repair), sweep triggers are recorded as pending. A counter, not a flag, so one
// pauser's resume cannot lift another's pause.
let pauseDepth = 0;
let reconcilePending = false;
let materializePending = false;
// WHY: main.ts wraps the one-shot slug repair in these. A sweep running on a stale record snapshot
// re-creates files and local copies the repair just moved or quarantined.
export function pauseSweeps(): void { pauseDepth++; }
export function resumeSweeps(): void {
  if (pauseDepth > 0) pauseDepth--;
  if (pauseDepth > 0) return; // still paused by another caller
  if (reconcilePending) { reconcilePending = false; runReconcile(); }
  if (materializePending) { materializePending = false; void materializeSweep(); }
}
// Keyed by the claude session id (the record id). Events for unannounced sessions still upsert.
const sessions = new Map<string, SessionCtx>();
const pendingActivity = new Map<string, NodeJS.Timeout>();

export function getConversationStore(): ConversationStore | null { return store; }

// In-main metadata-change notification (SESSION_META_CHANGED only reaches the renderer); the
// chatsearch index needs it.
const metaChangedListeners = new Set<() => void>();

export function onConversationMetaChanged(cb: () => void): () => void {
  metaChangedListeners.add(cb);
  return () => { metaChangedListeners.delete(cb); };
}

export function emitConversationMetaChanged(): void {
  for (const cb of metaChangedListeners) {
    // One bad listener must not break a metadata write.
    try { cb(); } catch { /* listener errors are not the writer's problem */ }
  }
}

export async function startConversationStore(opts?: {
  conversationsRoot?: string; namesRoot?: string; projectsDir?: string; topicsDir?: string; device?: string;
  nativeHomeRoot?: string;  // tests only — production reads ~/.youcoded
  // Startup kicks land as pending until the slug repair calls resumeSweeps().
  pauseSweeps?: boolean;
}): Promise<void> {
  // A second start without a stop would leak the subscription and the interval.
  stopConversationStore();
  const personalRoot = getManagedRoots()?.personalRoot;
  const root = opts?.conversationsRoot
    ?? (personalRoot ? path.join(personalRoot, 'Conversations') : null);
  if (!root) {
    // No managed roots: store stays off; answer buffered writes ok:false.
    storePhase = 'unavailable';
    await settlePendingMetaWrites();
    return;
  }
  projectsDir = opts?.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
  topicsDir = opts?.topicsDir ?? path.join(os.homedir(), '.claude', 'topics');
  nativeHomeRootOpt = opts?.nativeHomeRoot;
  device = opts?.device ?? os.hostname();
  store = createConversationStore(root);
  // Sibling of Conversations: older clients rewrite what is inside it.
  namingStore = createNamingStore(
    opts?.namesRoot ?? (personalRoot ? path.join(personalRoot, 'ConversationNames') : path.join(root, '..', 'ConversationNames')),
  );
  storePhase = 'ready';
  await settlePendingMetaWrites();

  // Subscribe once and hold the unsubscribe.
  unsubscribe = onSyncSpacesEvent((e: SpaceSyncEvent) => {
    // Sweep synced transcripts into the CC projects dir so another device's session resumes here.
    if (e.type === 'synced' && e.spaceId === 'personal' && e.updated) void materializeSweep();
  });

  // Pause BEFORE the detached kicks below.
  if (opts?.pauseSweeps) pauseSweeps();

  // Detached: the first run may mirror GBs and must not block startup.
  runReconcile();

  // Catch-up materialize: peer transcripts synced during a previous run are otherwise never written
  // to the local projects dir, since only a fresh 'synced' event sweeps.
  void materializeSweep();

  reconcileTimer = setInterval(() => { runReconcile(); }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
}

export function stopConversationStore(): void {
  unsubscribe?.(); unsubscribe = null;
  if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
  for (const t of pendingActivity.values()) clearTimeout(t);
  pendingActivity.clear();
  sessions.clear();
  handoffPins.clear(); // restarting the store invalidates pending admission owners
  // A leftover pause must not stick the next start's sweeps in "pending".
  namingStore = null;
  pauseDepth = 0;
  reconcilePending = false;
  materializePending = false;
  // WHY: settle queued writes only if a store was running. start() calls this first, while writes
  // queued for that same start are still waiting.
  const hadStore = store !== null;
  store = null;
  storePhase = 'starting';
  if (hadStore) void settlePendingMetaWrites();
}

export function noteSessionStarted(claudeSessionId: string, cwd: string, sessionProvider: SessionProvider): void {
  sessions.set(claudeSessionId, { cwd, provider: sessionProvider });
}

// The durable space copy. projectKey is basename(cwd), matching the reconciler's transcriptRef
// (not the CC slug). sessionProvider is required: each lane is separate.
function spaceTranscriptPath(projectKey: string, sessionId: string, sessionProvider: SessionProvider): string {
  return path.join(store!.root(), sessionProvider, 'transcripts', projectKey, `${sessionId}.jsonl`);
}
// SECURITY: transcriptRef arrives from synced peers; containedTranscriptPath refuses escapes.
export { containedTranscriptPath } from './transcript-path';
// This device's transcript path for a session.
// native mirrors NativeHome's sessionFilePath() (raw slug, not ccProjectSlug's drive-letter casing).
// antigravity is a sibling of `sessions/` so NativeHome does not list it as native.
export function localJsonlPath(cwd: string, sessionId: string, sessionProvider: SessionProvider): string {
  switch (sessionProvider) {
    case 'native': {
      const home = new NativeHome(nativeHomeRootOpt);
      return path.join(home.root, 'sessions', nativeStoreSlug(cwd), `${sessionId}.jsonl`);
    }
    case 'claude': return path.join(projectsDir, ccProjectSlug(cwd), `${sessionId}.jsonl`);
    case 'antigravity': return new AgyStore(nativeHomeRootOpt ?? os.homedir()).pathFor(cwd, sessionId);
    case 'shell': throw new Error('Shell sessions do not have transcript files.');
  }
}

// WHY: a pending exact import and its startup must fence late ordinary materialize commits too.
const handoffPins = new Map<string, symbol>();
export function pinHandoffDestination(id: string): { release: () => void; active: () => boolean } | null {
  if (handoffPins.has(id)) return null;
  const token = Symbol(id); handoffPins.set(id, token);
  return {
    release: () => { if (handoffPins.get(id) === token) handoffPins.delete(id); },
    active: () => handoffPins.get(id) === token,
  };
}

// Unknown providers are refused, never read through Claude's lane; callers skip the record.
export function asSessionProvider(provider: string): SessionProvider {
  if (!isSessionProvider(provider)) throw new Error(`Unsupported conversation provider: ${provider}`);
  return provider;
}

// Catch the lock-timeout rejection; the reconciler catches up a dropped write.
function safeUpsert(input: Parameters<ConversationStore['upsert']>[0]): void {
  store?.upsert(input).catch(() => { /* lock contention — reconciler catches up */ });
}

export function noteTranscriptEvent(claudeSessionId: string, ev: TranscriptEvent, sessionProvider: SessionProvider): void {
  if (!store) return;
  const ctx = sessions.get(claudeSessionId);
  const upsertNow = () => {
    // Clear the pending debounce so a stale upsert cannot fire later.
    const t = pendingActivity.get(claudeSessionId);
    if (t) { clearTimeout(t); pendingActivity.delete(claudeSessionId); }
    safeUpsert({
      id: claudeSessionId,
      provider: sessionProvider,
      // Leave undefined without a cwd so a real value is never overwritten with ''.
      projectName: ctx ? path.basename(ctx.cwd) : undefined,
      originalPath: ctx?.cwd,
      // ev.timestamp is the watcher's Date.now() ms, not the JSONL time.
      lastActive: new Date(ev.timestamp).toISOString(),
      device,
      transcriptRef: ctx
        ? `${sessionProvider}/transcripts/${path.basename(ctx.cwd)}/${claudeSessionId}.jsonl`
        : undefined,
      // Never written on its own: see noteModelUsed.
      lastUsedModel: ctx?.pendingModelRef,
    });
  };

  if (ev.type === 'turn-complete') {
    upsertNow();
    if (ctx && PROVIDER_CAPS[sessionProvider].syncsTranscript) {
      const key = path.basename(ctx.cwd);
      // Mirror, THEN nudge sync (chained), or the push could carry the pre-copy size.
      void mirrorIn({
        localJsonlPath: localJsonlPath(ctx.cwd, claudeSessionId, sessionProvider),
        spaceTranscriptPath: spaceTranscriptPath(key, claudeSessionId, sessionProvider),
      }).catch(() => { /* best-effort; the reconciler catches up */ }).then(() => {
        Promise.resolve(syncSpacesSyncNow('personal')).catch(() => { /* the poll covers a miss */ });
      }).catch(() => { /* a synchronous throw above must not become an unhandled rejection */ });
    }
    return;
  }

  // Chatty events debounce to one upsert per quiet window.
  if (!pendingActivity.has(claudeSessionId)) {
    const t = setTimeout(upsertNow, ACTIVITY_DEBOUNCE_MS);
    t.unref?.();
    pendingActivity.set(claudeSessionId, t);
  }
}

// Raw, timestamp-less title writer (the manual-name projection). Generated titles must use
// noteAutomaticTitle.
export function noteTitleChanged(claudeSessionId: string, title: string, sessionProvider: SessionProvider): Promise<MetaWriteResult> {
  return metaWrite(() => store!.setTitle(sessionProvider, claudeSessionId, title));
}

/**
 * The automatic title write: refuses when the user named the conversation by hand. A caller that
 * also paints the live pill must check ownership itself before broadcasting.
 */
export async function noteAutomaticTitle(
  claudeSessionId: string, title: string, sessionProvider: SessionProvider,
): Promise<MetaWriteResult> {
  if (await isSessionNameOwned(sessionProvider, claudeSessionId)) return { ok: true };
  // Also stored as `auto`, which "Use automatic name" restores.
  await mutateNamingRecord(sessionProvider, claudeSessionId, (cur) => (
    cur.manual ? cur : { ...cur, auto: title, autoAt: new Date().toISOString() }
  )).catch(() => null);
  return noteTitleChanged(claudeSessionId, title, sessionProvider);
}

/* ── Session name ownership ──
 * The naming record says who chose a name; ConversationRecord.title is its compatibility projection.
 */

/** The ownership record, or null when there is none / the store is off. */
export async function getNamingRecord(
  sessionProvider: SessionProvider, sessionId: string,
): Promise<NamingRecord | null> {
  if (!namingStore) return null;
  try { return await namingStore.get(sessionProvider, sessionId); } catch { return null; }
}

/** Read-modify-write the ownership record under its cross-process lock. */
export async function mutateNamingRecord(
  sessionProvider: string, sessionId: string, fn: (cur: NamingRecord) => NamingRecord,
): Promise<NamingRecord | null> {
  if (!namingStore) return null;
  return namingStore.mutate(sessionProvider, sessionId, fn);
}

/** True when the user has chosen this conversation's name by hand. */
export async function isSessionNameOwned(
  sessionProvider: SessionProvider, sessionId: string,
): Promise<boolean> {
  return isManuallyNamed(await getNamingRecord(sessionProvider, sessionId));
}

/** Manual name, else stored automatic name, else `fallback`. */
export async function resolveSessionName(
  sessionProvider: SessionProvider, sessionId: string, fallback: string,
): Promise<{ name: string; manual: boolean }> {
  return effectiveName(await getNamingRecord(sessionProvider, sessionId), fallback);
}

/** Save a typed name. Refuses blank input; saving the same text still takes ownership. */
export async function setManualSessionName(
  sessionProvider: SessionProvider, sessionId: string, raw: string,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const name = normalizeManualName(raw);
  if (!name) return { ok: false, error: 'Enter a name.' };
  if (!namingStore) {
    return { ok: false, error: 'Could not save — conversation storage is not available on this device.' };
  }
  const at = new Date().toISOString();
  try {
    await namingStore.mutate(sessionProvider, sessionId, (cur) => ({ ...cur, manual: name, manualAt: at }));
  } catch (e) {
    return { ok: false, error: `Could not save: ${writeFailed(e).error}` };
  }
  // After ownership is durable, so a crash between leaves the user owning the name.
  await metaWrite(() => store!.setTitle(sessionProvider, sessionId, name));
  return { ok: true, name };
}


// Which bucket a meta write lands in. `knownNative` (isNativeSessionId) misses a synced native row
// not yet materialized here, and writing it as claude seeds a phantom record that shadows it.
// Call inside the metaWrite thunk: at boot the store does not exist yet.
async function providerForWrite(id: string, knownNative: boolean): Promise<SessionProvider> {
  if (knownNative) return 'native';
  // Probe each other store-owned bucket; 'claude' is the deliberate last answer.
  for (const bucket of ['native', 'antigravity'] as const) {
    try { if (await store!.get(bucket, id)) return bucket; } catch { /* benign: an unreadable bucket just means this record is not there; the probe moves on and 'claude' stays the documented last answer */ }
  }
  return 'claude';
}

export function noteFlagChanged(claudeSessionId: string, flag: string, value: boolean, knownNative: boolean): Promise<MetaWriteResult> {
  return metaWrite(async () => {
    const provider = await providerForWrite(claudeSessionId, knownNative);
    await store!.setFlag(provider, claudeSessionId, flag, value);
  });
}

export function noteSessionNote(claudeSessionId: string, note: string, knownNative: boolean): Promise<MetaWriteResult> {
  return metaWrite(async () => {
    const provider = await providerForWrite(claudeSessionId, knownNative);
    await store!.setNote(provider, claudeSessionId, note);
  });
}

/**
 * Stash the session's model and upsert it only if a record already exists. NEVER seeds one: a
 * model-only record is a blank phantom that syncs everywhere and nothing deletes.
 */
export function noteModelUsed(sessionId: string, ref: PortableModelRef): void {
  const ctx = sessions.get(sessionId);
  if (!ctx) return;
  ctx.pendingModelRef = ref;
  const s = store;
  if (!s) return;
  void s.get(ctx.provider, sessionId)
    .then((rec) => {
      if (!rec) return;
      return s.upsert({ id: sessionId, provider: ctx.provider, lastUsedModel: ref });
    })
    .catch(() => { /* best-effort; the next transcript upsert folds it in anyway */ });
}

// Callers hoist the managed/saved-folder reads once per sweep rather than per record.

/** Resolver bound to this device's projects and saved folders, matching the materialize sweep.
 *  Build once per browse. */
export function buildLocalProjectResolver(): (rec: { projectName: string; originalPath: string }) => Promise<string | null> {
  const managed = new Map<string, string>(
    (getManagedRoots()?.listProjects() ?? []).map((p) => [p.name, p.path]),
  );
  let saved: Array<{ path: string }> = [];
  try { saved = readFolders(); } catch { /* saved folders unreadable */ }
  // One existence cache per browse.
  const existsCache = new Map<string, Promise<boolean>>();
  return (rec) => resolveLocalProject(rec, managed, saved, existsCache);
}

// Both synced buckets (antigravity conversations are not copied between computers). One try per
// bucket so a bad one cannot starve the other.
async function listAllProviders(s: ConversationStore): Promise<ConversationRecord[]> {
  const out: ConversationRecord[] = [];
  for (const p of ['claude', 'native'] as const) {
    try { out.push(...(await s.list(p))); } catch { /* isolated per bucket */ }
  }
  return out;
}

/** Checks a synced record passes before its transcript may overwrite a local one; null refuses
 *  (unknown provider, ref outside its lane, or escaping the space folder). */
function materializeSource(s: ConversationStore, rec: ConversationRecord): { sessionProvider: SessionProvider; src: string } | null {
  let sessionProvider: SessionProvider;
  try { sessionProvider = asSessionProvider(rec.provider); }
  catch { console.warn('[conversations] refused record with unsupported provider', rec.id); return null; }
  if (!laneMatches(sessionProvider, rec.transcriptRef)) {
    console.warn('[conversations] refused transcriptRef lane mismatch', rec.id);
    return null;
  }
  const src = containedTranscriptPath(s.root(), rec.transcriptRef);
  if (!src) { console.warn('[conversations] refused transcriptRef escaping space root', rec.id); return null; }
  return { sessionProvider, src };
}

async function materializeSweep(): Promise<void> {
  if (isOldChatSyncOff()) return; // switch-over: see runReconcile
  // Paused: resumeSweeps() re-fires.
  if (pauseDepth > 0) { materializePending = true; return; }
  perfMark('bg:materialize:start');
  try { await materializeSweepBody(); } finally { perfMark('bg:materialize:done'); }
}

async function materializeSweepBody(): Promise<void> {
  // Capture: stop() mid-sweep nulls the module field.
  const s = store;
  if (!s) return;
  const records = await listAllProviders(s);
  // Once per sweep, not per record.
  const managed = new Map<string, string>(
    (getManagedRoots()?.listProjects() ?? []).map((p) => [p.name, p.path]),
  );
  let saved: Array<{ path: string }> = [];
  try { saved = readFolders(); } catch { /* saved folders unreadable */ }
  // Read once; a surfaced fork (slug-repair.ts) stays frozen until a human resolves it.
  const heldForks = heldForkIds();
  // Probe project folders off the main thread up front, bounded.
  const existsCache = new Map<string, Promise<boolean>>();
  const resolvedLocals = await mapLimit(records, 16, (rec) =>
    rec.transcriptRef ? resolveLocalProject(rec, managed, saved, existsCache) : Promise.resolve(null));
  for (const [recIndex, rec] of records.entries()) {
    if (!rec.transcriptRef) continue; // no durable copy to materialize from
    if (heldForks.has(rec.id)) continue; // fork hold — frozen until resolved
    const source = materializeSource(s, rec);
    if (!source) continue; // one odd record is skipped, never aborts the sweep
    const { sessionProvider, src } = source;
    // NEVER materialize over a live session's transcript. Claude: the rename unlinks the inode CC is
    // appending to (POSIX; Windows containment is unreliable), so later turns are lost. Native: it
    // opens by path per append, so local turns would interleave with the space copy.
    // noteSessionEnded lifts the guard.
    if (sessions.has(rec.id) || handoffPins.has(rec.id)) continue;
    const local = resolvedLocals[recIndex];
    if (!local) continue;
    try {
      // WHY shouldCommit: a resume can land between the check above and the rename.
      await materializeOut({
        spaceTranscriptPath: src,
        localJsonlPath: localJsonlPath(local, rec.id, sessionProvider),
        shouldCommit: () => !sessions.has(rec.id) && !handoffPins.has(rec.id),
      });
    } catch { /* per-record isolation — one bad copy must not abort the sweep */ }
  }
}

// Session exit releases the materialize guard and applies any peer version at once.
export function noteSessionEnded(claudeSessionId: string): void {
  const ctx = sessions.get(claudeSessionId);
  sessions.delete(claudeSessionId); // release the guard first, even if the rest bails
  if (!store) return;
  // Gated on the local transcript being quiescent (see materializeOne).
  if (!handoffPins.has(claudeSessionId))
    void materializeOne(claudeSessionId, ctx?.cwd).catch(() => { /* never reject in main */ });
}

// materializeSweep for ONE session: wait for quiescence, then grow-only pull. The takeover
// requester also calls it to pull the holder's final turn, with no cwd.
export async function materializeOne(id: string, cwd?: string): Promise<void> {
  const s = store; if (!s) return;
  // A held fork is checked before any I/O.
  if (heldForkIds().has(id) || handoffPins.has(id)) {
    // Logged so a silent takeover no-op is diagnosable.
    log('INFO', 'ConversationStore', 'materialize skipped: fork held', { id });
    return;
  }
  // Each lookup is isolated.
  let rec: ConversationRecord | null = null;
  try { rec = await s.get('claude', id); } catch { rec = null; }
  if (!rec) {
    try { rec = await s.get('native', id); } catch { rec = null; }
  }
  // An empty-ref claude record can be a phantom shadowing the real native one, which would make this
  // pull silently no-op. Prefer the native record when it carries a transcript.
  if (rec && !rec.transcriptRef && rec.provider === 'claude') {
    let nativeRec: ConversationRecord | null = null;
    try { nativeRec = await s.get('native', id); } catch { nativeRec = null; }
    if (nativeRec?.transcriptRef) {
      console.warn('[conversations] native record shadowed by empty claude phantom — using native', id);
      rec = nativeRec;
    }
  }
  if (!rec?.transcriptRef) return;
  const source = materializeSource(s, rec);
  if (!source) return;
  const { sessionProvider, src } = source;
  // Read managed/saved folders only when cwd is unknown.
  let local = cwd;
  if (!local) {
    const managed = new Map<string, string>((getManagedRoots()?.listProjects() ?? []).map((p) => [p.name, p.path]));
    let saved: Array<{ path: string }> = [];
    try { saved = readFolders(); } catch { /* saved folders unreadable */ }
    local = (await resolveLocalProject(rec, managed, saved)) ?? undefined;
  }
  if (!local) return;
  const localPath = localJsonlPath(local, id, sessionProvider);
  // Still growing at the timeout: CC is flushing, so SKIP. Renaming over an open transcript
  // detaches its inode and loses turns.
  if (!(await waitForQuiescence(localPath))) return;
  // Re-opened during the wait: the live guard wins.
  if (sessions.has(id)) return;
  try {
    // WHY shouldCommit: a resume (takeover.ts) can land between the check above and the rename.
    await materializeOut({ spaceTranscriptPath: src, localJsonlPath: localPath, shouldCommit: () => !sessions.has(id) && !handoffPins.has(id) });
  } catch { /* grow-only copy failed — startup sweep catches up */ }
}

// True once the size holds steady across a probe interval; false if still growing at the timeout.
// space->local callers skip on false; local->space pushes anyway.
async function waitForQuiescence(localPath: string): Promise<boolean> {
  const started = Date.now();
  let prev = -1;
  while (Date.now() - started < QUIESCE_MAX_MS) {
    let size = 0;
    try { size = fs.statSync(localPath).size; } catch { size = 0; } // absent counts as quiescent
    if (size === prev) return true;
    prev = size;
    await new Promise((r) => setTimeout(r, QUIESCE_PROBE_MS));
  }
  return false;
}

// The caller supplies the writer's path, project cwd and a proven stop; finality and project
// identity are never inferred from flush or cwd guesses here.
export async function publishStoppedHandoff(
  context: TransferContext,
  writer: { provider: TransferContext['provider']; sessionId: string; transcriptPath: string; projectCwd: string },
  stopped: () => boolean,
  currentWriter: () => boolean,
): Promise<Publication> {
  const s = store;
  if (!s || heldForkIds().has(context.sessionId)) return { status: 'incomplete', reason: 'store or fork unavailable' };
  const record = await s.get(context.provider, context.sessionId).catch(() => null);
  if (!record) return { status: 'incomplete', reason: 'record absent' };
  return publishHandoffTranscript({ context, writer, stopped, currentWriter, record,
    conversationsRoot: s.root(), personalRoot: path.dirname(s.root()),
    // TransferContext.provider is 'claude' | 'native', so not native means Claude's folder.
    runtimeRoot: context.provider === 'native' ? path.join(new NativeHome(nativeHomeRootOpt).root, 'sessions') : projectsDir,
    resolveRecord: () => s.get(context.provider, context.sessionId),
  });
}

// A published local receipt is not delivery: bound a push after publication.
export async function syncPublishedHandoff(): Promise<void> {
  await syncSpacesSyncNowAwaited('personal', HANDOFF_SYNC_TIMEOUT_MS);
}

// WHY: the resume must use the validated project; an untrusted caller cwd cannot select one.
export async function resolveHandoffProject(context: TransferContext): Promise<string | null> {
  const s = store;
  if (!s || heldForkIds().has(context.sessionId) || sessions.has(context.sessionId)) return null;
  const record = await s.get(context.provider, context.sessionId).catch(() => null);
  if (!record || record.id !== context.sessionId || record.provider !== context.provider) return null;
  const managed = new Map<string, string>((getManagedRoots()?.listProjects() ?? []).map((p) => [p.name, p.path]));
  let saved: Array<{ path: string }> = [];
  try { saved = readFolders(); } catch { /* no saved folders */ }
  const project = await resolveLocalProject(record, managed, saved);
  return project && fs.existsSync(project) ? project : null;
}

export async function resolveSavedHandoffProject(context: TransferContext): Promise<string | null> {
  const project = await resolveHandoffProject(context);
  if (!project) return null;
  // WHY: a native resume with a binding would silently create a blank writer if the transcript is
  // missing.
  const file = localJsonlPath(project, context.sessionId, context.provider);
  try { return fs.lstatSync(file).isFile() ? project : null; } catch { return null; }
}

// The caller holds the pin for the whole import and startup; a live transcript is never replaced.
export async function importConfirmedHandoff(context: TransferContext, pinActive: () => boolean, mayCommit: () => boolean): Promise<FreshnessCheck> {
  const s = store;
  if (!s || heldForkIds().has(context.sessionId) || !handoffPins.has(context.sessionId) || !pinActive())
    return { status: 'incomplete', reason: 'store, fork or pin unavailable' };
  const record = await s.get(context.provider, context.sessionId).catch(() => null);
  if (!record || sessions.has(context.sessionId)) return { status: 'incomplete', reason: 'record absent or writer live' };
  const managed = new Map<string, string>((getManagedRoots()?.listProjects() ?? []).map((p) => [p.name, p.path]));
  let saved: Array<{ path: string }> = [];
  try { saved = readFolders(); } catch { /* no saved folders */ }
  const projectPath = await resolveLocalProject(record, managed, saved);
  if (!projectPath || !fs.existsSync(projectPath)) return { status: 'incomplete', reason: 'project missing' };
  const allowed = () => handoffPins.has(context.sessionId) && !sessions.has(context.sessionId) &&
    !heldForkIds().has(context.sessionId) && pinActive() && mayCommit();
  return importHandoffTranscript({ context, record, conversationsRoot: s.root(), personalRoot: path.dirname(s.root()),
    // TransferContext.provider is 'claude' | 'native', so not native means Claude's folder.
    runtimeRoot: context.provider === 'native' ? path.join(new NativeHome(nativeHomeRootOpt).root, 'sessions') : projectsDir,
    destination: localJsonlPath(projectPath, context.sessionId, context.provider), projectPath, mayCommit: allowed,
    resolveRecord: () => s.get(context.provider, context.sessionId),
  });
}

// Holder side of a takeover: wait for the flush, then push the final turn into the space. mirrorIn
// is grow-only and never touches CC's open file, so pushing after a timeout is safe.
export async function flushSessionToSpace(claudeSessionId: string): Promise<void> {
  const s = store; if (!s) return;
  const ctx = sessions.get(claudeSessionId);
  if (!ctx) return; // no cwd, so no transcript path
  if (!PROVIDER_CAPS[ctx.provider].syncsTranscript) return; // this kind of chat stays on its own computer
  const key = path.basename(ctx.cwd);
  const localPath = localJsonlPath(ctx.cwd, claudeSessionId, ctx.provider);
  await waitForQuiescence(localPath); // best-effort; push regardless
  // MIRROR-BEFORE-RELEASE: await the copy, or the push below could run before it lands.
  try { await mirrorIn({ localJsonlPath: localPath, spaceTranscriptPath: spaceTranscriptPath(key, claudeSessionId, ctx.provider) }); }
  catch { /* best-effort; the reconciler re-mirrors */ }
  // MIRROR-BEFORE-RELEASE: genuinely await the push (syncSpacesSyncNow resolves before git runs),
  // bounded so a slow network cannot wedge the handoff.
  try { await syncSpacesSyncNowAwaited('personal', HANDOFF_SYNC_TIMEOUT_MS); } catch { /* the poll covers a miss */ }
}

// WHY one chain for reconciler mirrors: started all at once, large copies fill the libuv threads and
// stall live chat reads and lease writes. Module-level, so a new pass queues behind the last.
// Turn-complete and flush mirrors stay independent.
let reconcileMirrorTail: Promise<unknown> = Promise.resolve();

function runReconcile(): void {
  // WHY no switch-over guard here (review): the reconciler also fills the conversation store (names, records, list entries) from LOCAL transcripts, which chats created after the switch still need. Its only old-sync part, the copy into the Personal space, is switched off inside mirrorIn.
  // Paused: resumeSweeps() re-fires.
  if (pauseDepth > 0) { reconcilePending = true; return; }
  if (!store) return;
  const s = store;
  // Known folders recover exact project names for CC slugs, avoiding orphan duplicate transcripts.
  const knownFolders: string[] = [
    ...(getManagedRoots()?.listProjects() ?? []).map((p) => p.path),
  ];
  try { knownFolders.push(...readFolders().map((f) => f.path)); }
  catch { /* saved folders unreadable — managed projects still cover most cases */ }
  // A held fork is frozen in this direction too. Read once per run.
  const heldForks = heldForkIds();
  // Marks for the perf rig: the run is detached.
  perfMark('bg:reconcile:start');
  void reconcile({
    projectsDir, topicsDir, store: s, device, knownFolders,
    // Best-effort: a throw must not abort the scan.
    mirror: (localPath: string, projectKey: string, sessionId: string) => {
      if (heldForks.has(sessionId)) return; // fork hold — frozen until resolved
      // 'claude' only: the reconciler scans CC's projects dir.
      // .catch on the chain: safeMirror cannot see an async rejection, and one failure must not
      // stop later copies. dest is resolved now so a bad path still throws synchronously.
      const dest = spaceTranscriptPath(projectKey, sessionId, 'claude');
      reconcileMirrorTail = reconcileMirrorTail
        .then(() => mirrorIn({ localJsonlPath: localPath, spaceTranscriptPath: dest }))
        .catch(() => { /* best-effort */ });
    },
  }).catch(() => { /* reconciler failure must never break startup (carry-forward 2) */ })
    .then(() => { perfMark('bg:reconcile:scan-done'); return reconcileMirrorTail; })
    .then(() => perfMark('bg:reconcile:copies-done'));
}
