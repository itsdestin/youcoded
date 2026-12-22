// Holder-side takeover: interrupt every live session holding the conversation, flush local->space,
// tell the screens it moved (before destroy), destroy, then release the lease only once no old
// writer can append. Injected deps so it is testable.
// NEVER throws (invoked fire-and-forget from a hub event). A failed quiesce, flush or teardown
// aborts without releasing the lease.

import { parseHandoffReceipt, type TransferContext } from './handoff-receipt';
import type { Publication } from './handoff-transcript';
import { isClaudeCode } from '../../shared/session-capabilities';

export interface HolderTakeoverDeps {
  sessionManager: {
    getSession(id: string): unknown | undefined;
    sendInput(id: string, text: string): boolean;
    destroySession(id: string): boolean;
    stopSessionForHandoff?(id: string): Promise<{ status: 'stopped' | 'unknown' }>;
  };
  sessionIdMap: Map<string, string>;                    // desktopId -> claudeId
  leaseClient: { release(sessionId: string): Promise<void> };
  flushSessionToSpace: (claudeSessionId: string) => Promise<void>;
  pushMoved: (desktopId: string, device?: string) => void;  // dual-path push (renderer + remote)
  // Which runtime a live desktop id is (wired to sessionManager.getSession(id)?.provider).
  // A native holder has no PTY, so it is quiesced instead of sent ESC. Undefined reads as CC/PTY.
  getProvider: (desktopId: string) => string | undefined;
  // Clears the send queue, aborts the turn and awaits it, so nothing appends past the flush.
  quiesceNative: (desktopId: string) => Promise<void>;
  // No-op for non-native ids. WHY: destroySession only tears down the PTY half; a native
  // HarnessSession would survive and keep writing the transcript.
  destroyNative: (desktopId: string) => Promise<void>;
  // Blocks new admissions until the holder has stopped writing.
  withAdmissionHandoff?: (id: string, teardown: () => Promise<void>) => Promise<void>;
  // From the actual watcher/host, never a synced record or cwd guess.
  captureWriter?: (desktopId: string, conversationId: string) => {
    provider: 'claude' | 'native'; sessionId: string; transcriptPath: string; projectCwd: string;
    persisted: () => boolean; current: () => boolean;
  } | null;
  pinSnapshot?: (id: string) => { active: () => boolean; release: () => void } | null;
  publishSnapshot?: (context: TransferContext, writer: { provider: TransferContext['provider']; sessionId: string; transcriptPath: string; projectCwd: string }, stopped: () => boolean, current: () => boolean) => Promise<Publication>;
  syncPublished?: () => Promise<void>;
  senderDeviceId?: string;
  protectUnsafe?: (id: string) => void;
  markExpectedExit?: (desktopId: string) => void;
  clearExpectedExit?: (desktopId: string) => void;
  // Lifts a quiesce's send refusal, ONLY if the handoff stops before the lease release; after it,
  // another device holds the conversation.
  endQuiesceNative?: (desktopId: string) => void;
  // The conversation left this device: stop Welcome back re-offering it. These destroys bypass
  // SESSION_DESTROY, which would otherwise untrack it.
  untrackWelcomeBack?: (desktopId: string) => void;
}

// Returns the async handler wired to the lease client's onTakeoverRequest.
export function createHolderTakeover(deps: HolderTakeoverDeps):
  (claudeId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => Promise<void> {
  const run = async (claudeId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => {
    void transferNonce;
    // Outer backstop for the never-throw contract.
    // A failed step retains the lease, so quiesced native sessions must get their sends back.
    const quiesced: string[] = [];
    let leaseReleased = false;
    try {
      // 1. Live sessions for this claude id; stale map entries are filtered out.
      const liveDesktopIds = [...deps.sessionIdMap.entries()]
        .filter(([, cid]) => cid === claudeId)
        .map(([did]) => did)
        .filter((did) => deps.sessionManager.getSession(did) !== undefined);

      // 2. None live: just release.
      if (liveDesktopIds.length === 0) {
        console.log(`[takeover] holder ${claudeId.slice(0, 8)}: no live session — releasing lease only`);
        try { await deps.leaseClient.release(claudeId); } catch { /* best-effort */ }
        return;
      }
      if (deps.captureWriter && deps.pinSnapshot) {
        // WHY: pin before the first interrupt, so exit cleanup cannot materialize peer bytes over
        // the final source.
        const pin = deps.pinSnapshot(claudeId);
        if (!pin) { deps.protectUnsafe?.(claudeId); return; }
        try {
          const writers = liveDesktopIds.map((id) => ({ id, evidence: deps.captureWriter!(id, claudeId) }));
          const first = writers[0]?.evidence;
          if (!first || writers.some(({ evidence }) => !evidence || evidence.provider !== first.provider ||
              evidence.sessionId !== claudeId || evidence.transcriptPath !== first.transcriptPath ||
              evidence.projectCwd !== first.projectCwd || !evidence.current())) {
            deps.protectUnsafe?.(claudeId); return;
          }
          const context: TransferContext | null = transferNonce && from?.deviceId && deps.senderDeviceId
            ? { transferNonce, sessionId: claudeId, provider: first.provider,
              requesterDeviceId: from.deviceId, senderDeviceId: deps.senderDeviceId } : null;
          const validContext = context && !!parseHandoffReceipt({ ...context, v: 1, byteLength: 1, sha256: '0'.repeat(64) });
          for (const { id, evidence } of writers) {
            if (!evidence?.current() || !pin.active()) { deps.protectUnsafe?.(claudeId); return; }
            try {
              // AGY-SILENT-DEFAULT: evidence.provider is typed claude|native (writer capture refuses others); non-native => Claude Escape.
              if (evidence.provider === 'native') { quiesced.push(id); await deps.quiesceNative(id); }
              else if (!deps.sessionManager.sendInput(id, '\x1b')) throw new Error('interrupt unavailable');
            } catch { deps.protectUnsafe?.(claudeId); return; }
          }
          // Notify before the session is removed (best effort).
          for (const { id } of writers) try { deps.pushMoved(id, from?.device); } catch { /* no stop dependency */ }
          let proven = true;
          for (const { id, evidence } of writers) {
            try {
              deps.markExpectedExit?.(id);
              if (evidence!.provider === 'native') {
                await deps.destroyNative(id);
                dropQuiesced(id);
                const destroyed = deps.sessionManager.destroySession(id);
                // Untrack whatever the proof says: this device no longer holds it.
                deps.untrackWelcomeBack?.(id);
                if (!destroyed || !evidence!.persisted()) proven = false;
              } else {
                const stopped = (await deps.sessionManager.stopSessionForHandoff?.(id))?.status === 'stopped';
                // Untrack unconditionally: calling stop gives up the writer.
                deps.untrackWelcomeBack?.(id);
                if (!stopped) proven = false;
              }
            } catch { proven = false; }
          }
          if (!proven) { deps.protectUnsafe?.(claudeId); return; }
          const noCompetitor = () => ![...deps.sessionIdMap.entries()].some(([id, cid]) =>
            cid === claudeId && !!deps.sessionManager.getSession(id));
          if (!noCompetitor() || !writers.every(({ evidence }) => evidence?.current())) {
            deps.protectUnsafe?.(claudeId); return;
          }
          // No receipt is recoverable; release does not imply fresh bytes arrived.
          if (validContext && context && deps.publishSnapshot && first.current() && pin.active() && noCompetitor() &&
              writers.every(({ evidence }) => evidence?.current())) {
            try {
              const result = await deps.publishSnapshot(context, first,
                () => proven && pin.active() && writers.every(({ evidence }) => evidence?.persisted()),
                () => pin.active() && noCompetitor() && writers.every(({ evidence }) => evidence?.current()));
              if (result.status === 'published') void deps.syncPublished?.().catch(() => {});
            } catch { /* incomplete: no receipt claimed */ }
          }
          if (!noCompetitor() || !writers.every(({ evidence }) => evidence?.current())) {
            deps.protectUnsafe?.(claudeId); return;
          }
          // Set before the call: after an attempted release no refusal is lifted.
          leaseReleased = true;
          try { await deps.leaseClient.release(claudeId); } catch { /* best effort */ }
        } finally {
          pin.release();
          for (const id of liveDesktopIds) deps.clearExpectedExit?.(id);
        }
        return;
      }
      console.log(`[takeover] holder ${claudeId.slice(0, 8)}: quiescing ${liveDesktopIds.length} live holder(s)`);
      // 3. Interrupt EVERY live holder before the single flush (a create+resume pair can map two ids;
      //    one left running is a second writer). Native: quiesce and await. CC: one ESC byte, which
      //    reaches Ink as a fresh keystroke.
      for (const desktopId of liveDesktopIds) {
        try {
          const holderProvider = deps.getProvider(desktopId);
          if (holderProvider === 'native') {
            quiesced.push(desktopId);
            await deps.quiesceNative(desktopId);
          } else if (isClaudeCode(holderProvider)) { // claude or unmapped = the PTY holder
            deps.sessionManager.sendInput(desktopId, '\x1b');
          } else {
            // An ESC to any other provider is a silent no-op; throwing retains the lease.
            throw new Error(`no takeover interrupt for provider ${String(holderProvider)}`);
          }
        } catch (e) {
          // Handing the lease away with a live writer is worse than retaining it.
          console.warn(`[takeover] holder ${claudeId.slice(0, 8)}: quiesce/interrupt failed:`, e);
          return;
        }
      }

      // 4-5. MIRROR-BEFORE-RELEASE: the requester pulls as soon as it sees the release, so the final
      //      turn must already be in the space.
      console.log(`[takeover] holder ${claudeId.slice(0, 8)}: flushing to space`);
      try { await deps.flushSessionToSpace(claudeId); } catch (e) { console.warn(`[takeover] holder ${claudeId.slice(0, 8)}: flush failed:`, e); return; }

      // 6-7. pushMoved runs before destroy so the "moved to <device>" banner can attach. It can throw
      //    (ws.send), so each id is isolated.
      for (const desktopId of liveDesktopIds) {
        try { deps.pushMoved(desktopId, from?.device); } catch { /* best-effort */ }
        // Native teardown before destroySession, awaited so the append chain drains before release.
        try {
          await deps.destroyNative(desktopId);
          dropQuiesced(desktopId);
          const destroyed = deps.sessionManager.destroySession(desktopId);
          // Moved, whether or not destroy returned true.
          deps.untrackWelcomeBack?.(desktopId);
          if (!destroyed) return;
        } catch (e) { console.warn('[takeover] teardown failed; retaining lease', e); return; }
      }
      // Never release while an old session can still append.
      leaseReleased = true;
      try { await deps.leaseClient.release(claudeId); } catch { /* best-effort */ }
      console.log(`[takeover] holder ${claudeId.slice(0, 8)}: handoff complete`);
    } catch (e) { console.warn(`[takeover] holder ${claudeId.slice(0, 8)}: unexpected escape:`, e); /* never surface out of a fire-and-forget hub-event handler */ }
    finally {
      // Stopped before release: the session is still ours, so lift the send refusal.
      if (!leaseReleased) for (const id of quiesced) { try { deps.endQuiesceNative?.(id); } catch { /* best-effort */ } }
    }
    // Guard -1: splice(-1, 1) would drop an unrelated id.
    function dropQuiesced(id: string): void {
      const at = quiesced.indexOf(id);
      if (at !== -1) quiesced.splice(at, 1);
    }
  };
  return (id, from, transferNonce) => deps.withAdmissionHandoff
    ? deps.withAdmissionHandoff(id, () => run(id, from, transferNonce))
    : run(id, from, transferNonce);
}

// Requester side: ask the holder to hand off, wait for the lease to free, then pull the final turn.
// Session creation acquires the lease. NEVER throws: the caller warns and resumes anyway.
export interface RequesterTakeoverDeps {
  leaseClient: {
    // `null` = no delivery path.
    takeover(sessionId: string, transferNonce?: string): Promise<unknown | null>;
    // `self` is deviceId-derived. Never use `device`: two installs can share a hostname.
    query(sessionId: string): Promise<{ held: boolean; device?: string; self?: boolean }>;
  };
  syncNow: () => Promise<unknown> | unknown;            // syncSpacesSyncNow('personal')
  materializeOne: (sessionId: string) => Promise<void>; // pull the peer's final turn
  forceAcquire: (sessionId: string) => Promise<unknown>;// overwrite a stale lease
  delay: (ms: number) => Promise<void>;
}

// 'undeliverable': the holder was never asked. 'timeout': the request was sent but no handoff was
// confirmed, which does not prove the device was reached.
export interface RequesterOutcome { outcome: 'ready' | 'timeout' | 'error' | 'undeliverable' }

// Named type so ipc-handlers need not import main.ts.
export type RequesterTakeoverType = ReturnType<typeof createRequesterTakeover>;

// Pinned by tests/handoff-timing-contract.test.ts.
export const REQUESTER_MAX_MS = 25_000;

export function createRequesterTakeover(deps: RequesterTakeoverDeps) {
  const POLL_MS = 1_000;
  // Must exceed the holder's QUIESCE_MAX_MS + HANDOFF_SYNC_TIMEOUT_MS (conversations/service.ts),
  // or a healthy handoff trips the force dialog.
  const MAX_MS = REQUESTER_MAX_MS;
  return {
    async takeover(sessionId: string, transferNonce?: string): Promise<RequesterOutcome> {
      try {
        // null means never delivered (offline or dropped), so do not poll.
        // The backend attempt owns one stable nonce; never make a new one for a retry.
        const sent = await deps.leaseClient.takeover(sessionId, transferNonce);
        if (sent === null) return { outcome: 'undeliverable' };
        const started = Date.now();
        // Query before the first sleep, so a free lease returns at once.
        while (Date.now() - started < MAX_MS) {
          const q = await deps.leaseClient.query(sessionId);
          // Free, or held by us (self, keyed on deviceId).
          if (!q.held || q.self) {
            // Only prepares the transcript; session creation claims the lease.
            await Promise.resolve(deps.syncNow()).catch(() => {});
            try { await deps.materializeOne(sessionId); } catch { /* best-effort; startup sweep catches up */ }
            return { outcome: 'ready' };
          }
          await deps.delay(POLL_MS);
        }
        // Never released: the caller offers a force.
        return { outcome: 'timeout' };
      } catch { return { outcome: 'error' }; }
    },
    async force(sessionId: string): Promise<{ ok: boolean }> {
      try {
        // Overwrite the stale lease, then pull the latest.
        const result = await deps.forceAcquire(sessionId);
        // A dropped hub response is not confirmation.
        if (!result || (result as { ok?: boolean }).ok !== true) return { ok: false };
        await Promise.resolve(deps.syncNow()).catch(() => {});
        try { await deps.materializeOne(sessionId); } catch { /* best-effort */ }
        return { ok: true };
      } catch { return { ok: false }; }
    },
  };
}
