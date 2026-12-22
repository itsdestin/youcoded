// Glue between AskpassServer and PermissionBroker's password ask: one verified
// connection becomes one PasswordRequest event, and the renderer's Confirm one
// write back to that socket. Also holds up-front passwords.
'use strict';

import { EventEmitter } from 'events';
import type { PermissionBroker, PasswordAskRequest } from './permission-broker';
import type { AskpassServer, AskpassAskEvent, AskpassRefusedEvent } from './askpass/askpass-server';
import { displayCommandFromSudoArgv, displayCommandFromArgv, sudoRealArgv } from './tools/admin-command';

/** Contract other modules code against. */
export interface AdminPasswordServiceLike {
  submit(requestId: string, password: string): boolean;
  /**
   * Called after an admin command is approved, BEFORE spawning. 'submitted' once a
   * password is typed (held in main for `expectedArgvLines`, the visible sudo argvs);
   * 'canceled' on Skip/Stop/close/quit. Never times out.
   */
  askUpFront(req: {
    sessionId: string;
    toolCallId: string;
    expectedArgvLines: string[][];
  }): Promise<'submitted' | 'canceled'>;
  /** Call on EVERY call exit: zeroes a held up-front password nobody consumed. */
  wipeUpfront(toolCallId: string): void;
  /**
   * Reason code of a refused request for this call, consumed on read, so the Bash
   * result can say what happened.
   */
  takeRefusal(toolCallId: string): string | undefined;
}

/** The only RunningCalls members used here. */
export interface AdminPasswordRunningCallsLike {
  markGranted(toolCallId: string): void;
  recordSudoPath(sudoExePath: string): void;
}

/**
 * A password typed before any askpass connection exists. It may only answer a sudo
 * whose argv is in `expectedArgvLines`; any other sudo gets the normal card.
 */
interface UpfrontHold {
  password: Buffer;
  expectedArgvLines: string[][];
}

/** An up-front ask awaiting submit or cancel; `resolve` settles askUpFront's promise. */
interface UpfrontWaiter {
  toolCallId: string;
  expectedArgvLines: string[][];
  resolve: (result: 'submitted' | 'canceled') => void;
}

function argvEquals(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** sudo's default passwd_tries; a sudoers override only makes "tries left" off. */
const SUDO_DEFAULT_TRIES = 3;

/**
 * Structural, not Pick<PermissionBroker>: EventEmitter's `on()` returns `this`,
 * which a plain test fake cannot satisfy.
 */
interface AdminPasswordBrokerLike {
  askPassword(req: PasswordAskRequest): string;
  withdraw(requestId: string): boolean;
  on(event: 'hook-event', cb: (e: { type: string; sessionId: string; payload: Record<string, unknown> }) => void): unknown;
}

/** As above, for AskpassServer. */
interface AdminPasswordAskpassLike {
  on(event: 'ask', cb: (e: AskpassAskEvent) => void): unknown;
  on(event: 'withdrawn', cb: (askId: string) => void): unknown;
  on(event: 'refused', cb: (e: AskpassRefusedEvent) => void): unknown;
  deliver(askId: string, password: Buffer): boolean;
  refuse(askId: string): boolean;
}

// Compile-time proof the real classes satisfy these contracts.
type _BrokerSatisfies = PermissionBroker extends AdminPasswordBrokerLike ? true : never;
type _AskpassSatisfies = AskpassServer extends AdminPasswordAskpassLike ? true : never;
const _brokerCheck: _BrokerSatisfies = true;
const _askpassCheck: _AskpassSatisfies = true;
void _brokerCheck;
void _askpassCheck;

export interface AdminPasswordServiceDeps {
  broker: AdminPasswordBrokerLike;
  askpass: AdminPasswordAskpassLike;
  /** Routes a specialist child's ask to its parent session. Undefined or null = not a child. */
  resolveSpecialistChild?: (sessionId: string) => {
    parentId: string;
    childId: string;
    agentType: string;
    title: string;
    parentToolCallId: string;
  } | null;
  /** Test override; defaults to Buffer.from(password, 'utf8'). */
  toBuffer?: (password: string) => Buffer;
  /** markGranted and recordSudoPath feed the `sudo -K` forget step. Defaults to no-ops. */
  runningCalls?: AdminPasswordRunningCallsLike;
}

export class AdminPasswordService extends EventEmitter implements AdminPasswordServiceLike {
  private readonly broker: AdminPasswordServiceDeps['broker'];
  private readonly askpass: AdminPasswordServiceDeps['askpass'];
  private readonly resolveSpecialistChild: AdminPasswordServiceDeps['resolveSpecialistChild'];
  private readonly toBuffer: (password: string) => Buffer;
  private readonly runningCalls: AdminPasswordRunningCallsLike;

  // Both directions, so either side can drop the mapping BEFORE an action that would
  // loop back through the other (see submit, onWithdrawn, onPasswordResolved).
  private readonly askIdByRequestId = new Map<string, string>();
  private readonly requestIdByAskId = new Map<string, string>();
  /** askId -> what submit() needs for a mid-command delivery. */
  private readonly askMeta = new Map<string, { toolCallId: string; sessionId: string; sudoPid: number; sudoExePath: string }>();

  // Up-front flow.
  private readonly upfrontByToolCallId = new Map<string, UpfrontHold>();
  private readonly upfrontWaiters = new Map<string, UpfrontWaiter>();

  // "Accepted" = no re-ask ~1s after delivery. Keyed by sudoPid so a retry (wrong
  // password) cancels it.
  private readonly acceptanceTimers = new Map<number, NodeJS.Timeout>();

  /** toolCallId -> first refusal reason, taken when the call's result is written. */
  private readonly refusals = new Map<string, string>();

  constructor(deps: AdminPasswordServiceDeps) {
    super();
    this.broker = deps.broker;
    this.askpass = deps.askpass;
    this.resolveSpecialistChild = deps.resolveSpecialistChild;
    this.toBuffer = deps.toBuffer ?? ((password: string) => Buffer.from(password, 'utf8'));
    this.runningCalls = deps.runningCalls ?? { markGranted: () => {}, recordSudoPath: () => {} };

    this.askpass.on('ask', (event: AskpassAskEvent) => this.onAsk(event));
    this.askpass.on('withdrawn', (askId: string) => this.onWithdrawn(askId));
    this.askpass.on('refused', (e: AskpassRefusedEvent) => {
      if (!this.refusals.has(e.toolCallId)) this.refusals.set(e.toolCallId, e.reason);
    });
    // Stop/Skip/close/quit cancel in the broker without coming here; PasswordResolved
    // is how we learn to refuse the waiting socket.
    this.broker.on('hook-event', (event: { type: string; payload: Record<string, unknown> }) => {
      if (event.type !== 'PasswordResolved') return;
      const requestId = event.payload._requestId;
      if (typeof requestId !== 'string') return;
      // A waiter still present means submit() did not resolve it (it removes it first).
      const waiter = this.upfrontWaiters.get(requestId);
      if (waiter) {
        this.upfrontWaiters.delete(requestId);
        waiter.resolve('canceled');
        return;
      }
      this.onPasswordResolved(requestId);
    });
  }

  private forget(requestId: string, askId: string): void {
    this.askIdByRequestId.delete(requestId);
    this.requestIdByAskId.delete(askId);
    this.askMeta.delete(askId);
  }

  /**
   * Fires "accepted" ~1s after delivery. onAsk clears it first: a new ask from the
   * same sudo means that password was wrong.
   */
  private clearAcceptanceTimer(sudoPid: number): void {
    const timer = this.acceptanceTimers.get(sudoPid);
    if (!timer) return;
    clearTimeout(timer);
    this.acceptanceTimers.delete(sudoPid);
  }

  private scheduleAcceptance(info: { sudoPid: number; sessionId: string; toolCallId: string }): void {
    this.clearAcceptanceTimer(info.sudoPid);
    const timer = setTimeout(() => {
      this.acceptanceTimers.delete(info.sudoPid);
      this.emit('accepted', { sessionId: info.sessionId, toolCallId: info.toolCallId });
    }, 1_000);
    // Never keep the process from exiting.
    timer.unref?.();
    this.acceptanceTimers.set(info.sudoPid, timer);
  }

  private onAsk(event: AskpassAskEvent): void {
    // A new ask voids any pending "accepted" for this sudo.
    this.clearAcceptanceTimer(event.sudoPid);

    // A held up-front password answers only the FIRST ask whose argv matches an
    // approved line, and is wiped then even if wrong (sudo asks again with a card).
    // A non-matching hidden sudo leaves the hold and gets the normal card.
    const hold = this.upfrontByToolCallId.get(event.toolCallId);
    if (hold) {
      const real = sudoRealArgv(event.sudoArgv);
      if (hold.expectedArgvLines.some((line) => argvEquals(line, real))) {
        this.upfrontByToolCallId.delete(event.toolCallId);
        this.askpass.deliver(event.askId, hold.password);  // deliver() zeroes it
        this.runningCalls.markGranted(event.toolCallId);
        this.runningCalls.recordSudoPath(event.sudoExePath);
        this.scheduleAcceptance({ sudoPid: event.sudoPid, sessionId: event.sessionId, toolCallId: event.toolCallId });
        return;
      }
    }

    const command = displayCommandFromSudoArgv(event.sudoArgv);
    // No triesLeft on the first ask; it appears only after a wrong password.
    const triesLeft = event.attempt > 0 ? SUDO_DEFAULT_TRIES - event.attempt : undefined;

    const child = this.resolveSpecialistChild?.(event.sessionId) ?? null;
    const req: PasswordAskRequest = {
      sessionId: child ? child.parentId : event.sessionId,
      toolUseId: event.toolCallId,
      command,
      via: event.via,
      triesLeft,
      specialist: child
        ? { childId: child.childId, agentType: child.agentType, title: child.title, parentToolCallId: child.parentToolCallId }
        : undefined,
      raisedBy: child ? child.childId : undefined,
    };
    const requestId = this.broker.askPassword(req);

    this.askIdByRequestId.set(requestId, event.askId);
    this.requestIdByAskId.set(event.askId, requestId);
    this.askMeta.set(event.askId, { toolCallId: event.toolCallId, sessionId: event.sessionId, sudoPid: event.sudoPid, sudoExePath: event.sudoExePath });
  }

  private onWithdrawn(askId: string): void {
    // The socket went away first: drop the mapping BEFORE telling the broker.
    const requestId = this.requestIdByAskId.get(askId);
    if (!requestId) return;
    this.forget(requestId, askId);
    this.broker.withdraw(requestId);
  }

  private onPasswordResolved(requestId: string): void {
    // The broker closed first: refuse the connection if still open. No-op after
    // submit(), which forgets the mapping before withdrawing.
    const askId = this.askIdByRequestId.get(requestId);
    if (!askId) return;
    this.forget(requestId, askId);
    this.askpass.refuse(askId);
  }

  /**
   * The password becomes a Buffer only here and goes straight to the verified
   * socket, which zeroes it. Never store or log `password`. False = request expired.
   */
  submit(requestId: string, password: string): boolean {
    // Up-front card: HOLD the password for the first matching ask.
    const waiter = this.upfrontWaiters.get(requestId);
    if (waiter) {
      this.upfrontWaiters.delete(requestId);
      this.upfrontByToolCallId.set(waiter.toolCallId, {
        password: this.toBuffer(password),
        expectedArgvLines: waiter.expectedArgvLines,
      });
      this.broker.withdraw(requestId);
      waiter.resolve('submitted');
      return true;
    }

    const askId = this.askIdByRequestId.get(requestId);
    if (!askId) return false;
    const meta = this.askMeta.get(askId);
    // Drop the mapping FIRST, or withdraw() would refuse the socket just delivered to.
    this.forget(requestId, askId);
    const delivered = this.askpass.deliver(askId, this.toBuffer(password));
    if (delivered && meta) {
      // Feeds the forget step. A delivery is not acceptance: a wrong password delivers too.
      this.runningCalls.markGranted(meta.toolCallId);
      this.runningCalls.recordSudoPath(meta.sudoExePath);
      this.scheduleAcceptance({ sudoPid: meta.sudoPid, sessionId: meta.sessionId, toolCallId: meta.toolCallId });
    }
    // Withdraw even if delivery failed, so every device watching loses the card.
    this.broker.withdraw(requestId);
    return delivered;
  }

  /** Card shows the first visible sudo line. */
  askUpFront(req: { sessionId: string; toolCallId: string; expectedArgvLines: string[][] }): Promise<'submitted' | 'canceled'> {
    const command = req.expectedArgvLines[0] ? displayCommandFromArgv(req.expectedArgvLines[0]) : '';
    const child = this.resolveSpecialistChild?.(req.sessionId) ?? null;
    const pwReq: PasswordAskRequest = {
      sessionId: child ? child.parentId : req.sessionId,
      toolUseId: req.toolCallId,
      command,
      specialist: child
        ? { childId: child.childId, agentType: child.agentType, title: child.title, parentToolCallId: child.parentToolCallId }
        : undefined,
      raisedBy: child ? child.childId : undefined,
    };
    const requestId = this.broker.askPassword(pwReq);
    return new Promise<'submitted' | 'canceled'>((resolve) => {
      this.upfrontWaiters.set(requestId, { toolCallId: req.toolCallId, expectedArgvLines: req.expectedArgvLines, resolve });
    });
  }

  takeRefusal(toolCallId: string): string | undefined {
    const reason = this.refusals.get(toolCallId);
    this.refusals.delete(toolCallId);
    return reason;
  }

  wipeUpfront(toolCallId: string): void {
    const hold = this.upfrontByToolCallId.get(toolCallId);
    if (!hold) return;
    this.upfrontByToolCallId.delete(toolCallId);
    hold.password.fill(0);
  }
}
