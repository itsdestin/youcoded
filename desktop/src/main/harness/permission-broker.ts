// PermissionBroker: owns pending native asks. Emits 'hook-event' in hook-relay's shape (CC's
// snake_case fields) so ToolCard renders it unchanged. Ids are 'native-' prefixed so
// permission:respond routes by id; interrupt cancels a session's asks (PermissionExpired).
import { cleanNote, declinedResult } from '../../shared/declined-result';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import type { GrantScope } from '../../shared/bash-grant-shapes';
import type { NativePermissionMode } from '../../shared/permission-types';
import { isAdminApprovalScope, type AdminApprovalScope } from '../../shared/admin-approval';
import { adminCommandVerdict } from './tools/admin-command';
import { bareDocCommentsToolName } from '../../shared/doc-comments-mcp';
import type { HookEvent, FloorStop } from '../../shared/types';
import { isFileEditTool } from '../../shared/edit-grants';
import { takeAnswerNote } from '../permission-answer-note';

export interface AskRequest {
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /** Winning rule was the destructive deny-list: warn on Always-allow. */
  denyListed: boolean;
  /** Forced by a path outside the session cwd, which skips rules on every later call too, so
   * "Always allow" is hidden. Path-subject tool asks only. */
  external?: boolean;
  /** Forced by a floor below every rule (protected-folder removal, secret file): no grant could
   * skip it, so none is offered or remembered. Separate from `external`, which specialists get
   * refused outright. */
  floorStop?: FloorStop;
  /** Why the automatic check is asking, as one sentence for the card. Sent with denyListed: true. */
  checkNote?: string;
  /** Mode at ask time; Full-auto + denyListed shows the safety-stop footer. On a plan ask
   *  (ExitPlanMode): the mode Approve goes back to. */
  permissionMode?: NativePermissionMode;
  /** This Bash shell (never PowerShell) reads chains the way the engine does, so the card may offer
   * "Each part on its own". False = PowerShell: nor "this website only". Absent = not said. */
  chainsHonoured?: boolean;
  /** A hire only: see automaticDelegatedModels. */
  automaticModels?: { budget?: string; frontier?: string };
  /** A hire only: tools this chat's assistant has switched off, which its helpers never get. */
  blockedTools?: string[];
  /** The specialist child that raised a routed ask; `sessionId` is already the parent's. Kept so
   * cancelSession(childId) finds it. */
  raisedBy?: string;
  /** Labels the card with the specialist; `parentToolCallId` nests it under that Task card. */
  specialist?: { childId: string; agentType: string; title: string; parentToolCallId: string };
  /** Exact permission-engine subject. Not sent to the renderer: child-ask-router reads it to
   * persist a specialist "Always allow" as that rule, not a broader one. */
  subject?: string;
}
export interface AskDecision {
  behavior: 'allow' | 'deny' | 'canceled';
  /** "Always allow": the caller persists the rule. */
  always?: boolean;
  /** AskUserQuestion answers; dropped for ordinary permission asks. */
  updatedInput?: Record<string, unknown>;
  /** Model-facing reason for a policy deny. Unset for a real user decline, which gets the
   * harness's "user declined" copy. */
  message?: string;
  /** Grant width for "Always allow". A selector, never a pattern: the renderer must not name the
   * rule it grants itself (remembered rules outrank the deny-list). Defaults to narrow. */
  grantScope?: GrantScope;
  /** Memory-only consent to outside-folder edits, never a stored rule. */
  allowExternalEditsForSession?: boolean;
  /** Memory-only consent to edit inside the project for this conversation. Never stored. */
  allowEditsForChat?: boolean;
  /** Memory-only consent to comments on outside files for this chat. */
  allowOutsideCommentsForSession?: boolean;
  /** Admin choice; never accepted on other asks or a deny. */
  adminApprovalScope?: AdminApprovalScope;
  /** A HUMAN said no (set only by respond(), desktop and remote, routed child asks included). On
   * interactive asks a dismissal ends the turn. Policy denials (child-ask-router, eval/run-case's
   * jail) must leave it unset: a bare deny means "not allowed, carry on". */
  dismissed?: boolean;
}

// No timeout or late-answer route: an ask stays pending until answered or canceled.

// A password ask shares the pending map but resolves only through withdraw(), never respond().
type AskKind = 'permission' | 'password';

interface PendingAsk {
  kind: AskKind;
  sessionId: string;
  /** Raising child, read only by cancelSession. Also set on routed password asks. */
  raisedBy?: string;
  /** Permission asks only; a password ask has no decision. */
  resolve?: (d: AskDecision) => void;
  /** Only a permission ask may mint an outside-edit grant. */
  canGrantExternalEdits?: boolean;
  /** Only a main assistant's outside-file comment ask. */
  canGrantOutsideComments?: boolean;
  /** Only the main assistant's ordinary Write/Edit ask. */
  canGrantEditsForChat?: boolean;
  canGrantAdmin?: boolean;
  /** The emitted request minus timestamp, so the heartbeat re-announces it byte-identically. */
  announcement: { sessionId: string; type: 'PermissionRequest' | 'PasswordRequest'; payload: Record<string, unknown> };
}

/** A Bash sudo waiting for the computer password. NEVER carries a password field or `tool_input`;
 * the card wording is fixed. */
export interface PasswordAskRequest {
  sessionId: string;
  toolUseId: string;
  /** The command sudo will run, from the sudo process's own argv, never from the helper or `-p`. */
  command: string;
  via?: string;
  triesLeft?: number;
  /** As AskRequest.specialist. */
  specialist?: { childId: string; agentType: string; title: string; parentToolCallId: string };
  /** As AskRequest.raisedBy: cancelSession and `ownOnly` need it. */
  raisedBy?: string;
}

/** Open asks re-announce on this beat. A root ask has no timeout, so a card lost in delivery
 * (overwritten, replay after reload, dropped event) would hang the turn silently.
 * PERMISSION_REQUEST is idempotent on repeat for this. */
export const ASK_REANNOUNCE_MS = 3_000;

export class PermissionBroker extends EventEmitter {
  private pending = new Map<string, PendingAsk>();
  /** One interval for all open asks. */
  private reannounceTimer?: ReturnType<typeof setInterval>;

  /** Resolves only on an answer or cancel, never a timer. */
  ask(req: AskRequest): Promise<AskDecision> {
    const requestId = `native-${randomUUID()}`;
    return new Promise<AskDecision>((resolve) => {
      // Field names must match hook-dispatcher.ts: tool_name, tool_input, _requestId.
      const announcement = {
        sessionId: req.sessionId,
        type: 'PermissionRequest' as const,
        payload: {
          _requestId: requestId,
          tool_name: req.toolName,
          tool_input: req.toolInput,
          denyListed: req.denyListed,
          external: req.external === true,
          // Spread so it is absent unless the floor fired.
          ...(req.floorStop ? { floorStop: req.floorStop } : {}),
          ...(req.checkNote ? { checkNote: req.checkNote } : {}),
          ...(req.specialist ? { specialist: req.specialist } : {}),
          // Spread so the CC-path payload stays byte-identical.
          ...(req.permissionMode ? { permissionMode: req.permissionMode } : {}),
          ...(req.chainsHonoured !== undefined ? { chainsHonoured: req.chainsHonoured } : {}),
          ...(req.automaticModels ? { automaticModels: req.automaticModels } : {}),
          ...(req.blockedTools ? { blockedTools: req.blockedTools } : {}),
        },
      };
      const entry: PendingAsk = {
        kind: 'permission',
        sessionId: req.sessionId,
        raisedBy: req.raisedBy,
        // The renderer supplies a choice, not authority: only a main assistant's Full Auto Write/Edit
        // outside-folder ask can mint this.
        canGrantExternalEdits: req.external === true && req.permissionMode === 'full-auto'
          && !req.raisedBy && isFileEditTool(req.toolName),
        // Only the main assistant's outside-file comment ask can grant chat-wide comment access.
        canGrantOutsideComments: req.external === true && !req.raisedBy && bareDocCommentsToolName(req.toolName) !== null,
        // Outside-folder and floor-forced asks can never mint "edits for this chat".
        canGrantEditsForChat: req.external !== true && !req.floorStop && !req.checkNote && !req.raisedBy
          && isFileEditTool(req.toolName),
        // A renderer selector cannot turn an unrelated approval into admin authority.
        canGrantAdmin: req.toolName === 'Bash' && (!req.floorStop || req.floorStop === 'admin')
          && typeof req.toolInput.command === 'string' && adminCommandVerdict(req.toolInput.command)?.kind === 'admin',
        resolve,
        announcement,
      };
      this.pending.set(requestId, entry);
      this.syncReannounceTimer();
      this.emitAnnouncement(entry);
    });
  }

  /** Not a Promise: the askpass server delivers or refuses out of band and calls withdraw().
   * Returns the requestId the caller maps to the askpass askId. */
  askPassword(req: PasswordAskRequest): string {
    const requestId = `native-pw-${randomUUID()}`;
    const announcement = {
      sessionId: req.sessionId,
      type: 'PasswordRequest' as const,
      payload: {
        _requestId: requestId,
        toolUseId: req.toolUseId,
        command: req.command,
        // Spread as above. The payload must NEVER carry a `password` field or `tool_input`.
        ...(req.via ? { via: req.via } : {}),
        ...(typeof req.triesLeft === 'number' ? { triesLeft: req.triesLeft } : {}),
        ...(req.specialist ? { specialist: req.specialist } : {}),
      },
    };
    const entry: PendingAsk = {
      kind: 'password',
      sessionId: req.sessionId,
      raisedBy: req.raisedBy,
      announcement,
    };
    this.pending.set(requestId, entry);
    this.syncReannounceTimer();
    this.emitAnnouncement(entry);
    return requestId;
  }

  /** The only way a password ask leaves pending. False for unknown ids and permission asks: it
   * and respond() must never cross. */
  withdraw(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind !== 'password') return false;
    this.removeEntry(requestId, entry);
    return true;
  }

  /** The one builder for live, heartbeat and replayed events. `type` comes from the stored
   * announcement (a password ask must not become a PermissionRequest), and `payload` is copied so
   * one listener's mutation cannot alter later beats. */
  private requestEventFor(entry: PendingAsk): HookEvent {
    return {
      sessionId: entry.announcement.sessionId,
      type: entry.announcement.type,
      payload: { ...entry.announcement.payload },
      timestamp: Date.now(),
    };
  }

  private emitAnnouncement(entry: PendingAsk): void {
    this.emit('hook-event', this.requestEventFor(entry));
  }

  /** An open ask lives only here, so a renderer reload replays it; otherwise the rebuilt card has
   * no buttons and the turn hangs. */
  pendingEventsFor(sessionId: string): HookEvent[] {
    const events: HookEvent[] = [];
    for (const entry of this.pending.values()) {
      if (entry.sessionId !== sessionId) continue;
      events.push(this.requestEventFor(entry));
    }
    return events;
  }

  /** Re-emit every open ask. */
  private reannounce(): void {
    for (const entry of this.pending.values()) {
      this.emitAnnouncement(entry);
    }
  }

  /** Idempotent; run after any change to `pending`. */
  private syncReannounceTimer(): void {
    const answerable = this.pending.size > 0;
    if (answerable && !this.reannounceTimer) {
      this.reannounceTimer = setInterval(() => this.reannounce(), ASK_REANNOUNCE_MS);
      // Unanswered asks must not keep the process from exiting.
      this.reannounceTimer.unref?.();
    } else if (!answerable && this.reannounceTimer) {
      clearInterval(this.reannounceTimer);
      this.reannounceTimer = undefined;
    }
  }

  /** False when the id isn't ours: the caller falls through to hookRelay. */
  respond(requestId: string, decision: Record<string, unknown>): boolean {
    const entry = this.pending.get(requestId);
    // Password asks have no `resolve`: ignore them like an unknown id.
    if (!entry || entry.kind === 'password') return false;
    // ToolCard sends { decision: { behavior }, updatedPermissions? }; a flat { behavior } also works.
    const inner = (decision.decision as Record<string, unknown> | undefined) ?? decision;
    const behavior = inner.behavior === 'allow' ? 'allow' : 'deny';
    // A deny with updatedPermissions must not become an allow-always rule.
    const always =
      behavior === 'allow' &&
      Array.isArray(decision.updatedPermissions) &&
      decision.updatedPermissions.length > 0;
    // AskUserQuestion answers pass through untouched and never influence `always`.
    const updatedInput = inner.updatedInput && typeof inner.updatedInput === 'object'
      ? (inner.updatedInput as Record<string, unknown>) : undefined;
    // Persisted, so fail narrow on anything but the two literals; the session re-derives it too.
    const grantScope: GrantScope = decision.grantScope === 'wide' || decision.grantScope === 'folder' ? decision.grantScope : 'exact';
    const note = behavior === 'deny' ? cleanNote(inner.note) : undefined;
    // Mark a human "no" (see AskDecision.dismissed).
    const resolved: AskDecision = {
      behavior, always, grantScope,
      ...(behavior === 'allow' && entry.canGrantAdmin && isAdminApprovalScope(decision.adminApprovalScope)
        ? { adminApprovalScope: decision.adminApprovalScope } : {}),
      ...(behavior === 'allow' && entry.canGrantExternalEdits && decision.allowExternalEditsForSession === true
        ? { allowExternalEditsForSession: true } : {}),
      ...(behavior === 'allow' && entry.canGrantEditsForChat && decision.allowEditsForChat === true
        ? { allowEditsForChat: true } : {}),
      ...(behavior === 'allow' && entry.canGrantOutsideComments && decision.allowOutsideCommentsForSession === true
        ? { allowOutsideCommentsForSession: true } : {}),
      ...(behavior === 'deny' ? { dismissed: true } : {}), ...(note ? { message: declinedResult(note) } : {}), ...(updatedInput ? { updatedInput } : {}),
    };

    this.removeEntry(requestId, entry);
    // Non-null: password entries returned above.
    entry.resolve!(resolved);
    return true;
  }

  /** Is this child's routed ask still waiting? Without this a paused helper reads as "stuck". */
  isWaitingOnUser(childId: string): boolean {
    for (const entry of this.pending.values()) if (entry.raisedBy === childId) return true;
    return false;
  }

  /** `ownOnly` (Stop) spares asks routed from background specialists, which keep running.
   * A foreground child's asks still go via its own cancelSession(childId). */
  cancelSession(sessionId: string, opts?: { ownOnly?: boolean }): void {
    for (const [id, entry] of [...this.pending]) {
      // Skip only asks raised by someone else.
      if (opts?.ownOnly && entry.raisedBy && entry.raisedBy !== sessionId) continue;
      // `sessionId` is the card's home session, `raisedBy` the child: tearing down either cancels.
      if (entry.sessionId !== sessionId && entry.raisedBy !== sessionId) continue;
      this.cancelOne(id, entry);
    }
  }

  /** Cancel every pending ask (shutdown / destroyAll). */
  cancelAll(): void {
    for (const [id, entry] of [...this.pending]) {
      this.cancelOne(id, entry);
    }
  }

  private cancelOne(id: string, entry: PendingAsk): void {
    this.removeEntry(id, entry);
    // No 'PasswordExpired' event: PasswordResolved is the signal, and admin-password-service
    // refuses the socket on it.
    if (entry.kind === 'password') return;
    // Emitted AFTER PermissionResolved, or RemoteServer's purge would delete this Expired too.
    this.emit('hook-event', {
      sessionId: entry.sessionId,
      type: 'PermissionExpired',
      payload: { _requestId: id },
      timestamp: Date.now(),
    });
    entry.resolve!({ behavior: 'canceled' });
  }

  /** The one place a pending ask is removed. Every removal emits *Resolved so RemoteServer purges
   * its buffer; otherwise a reconnecting phone replays an answered card with dead buttons. */
  private removeEntry(id: string, entry: PendingAsk): void {
    this.pending.delete(id);
    this.syncReannounceTimer();
    this.emit('hook-event', {
      sessionId: entry.sessionId,
      // Password asks get their own terminal type.
      type: entry.kind === 'password' ? 'PasswordResolved' : 'PermissionResolved',
      // WHY: names the paired device that answered, when one did (Destin, watching deck W-12). Empty for a local answer.
      payload: { _requestId: id, ...takeAnswerNote(id) },
      timestamp: Date.now(),
    });
  }
}
