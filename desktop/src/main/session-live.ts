// session-live.ts — the computer's own reading of a Claude Code session's live facts (one-core R5-4a, seam S5).
//
// WHY (2026-10-01 one-core R5-4a): Claude Code keeps its permission mode, its model and its compaction in its own terminal and
// transcript, and every screen used to work them out for itself from the terminal text it happened to hold: a phone that connected after
// the mode footer had scrolled off showed the launch mode, the screen you did NOT type /compact on never showed the spinner, and
// "Switched to Opus" appeared only where it was typed. This file reads those signals ONCE, in the main process (which already relays every
// terminal byte, every input and every hook), and publishes each as a numbered event in the session's record (session-record.ts), so every
// screen draws the same thing in the same place.
//
// What it reads, and from what (each Claude Code-coupled signal has an entry in docs/cc-dependencies.md → "Live facts read in main"):
//   - the permission mode, from the footer text Claude Code prints after a Shift+Tab ("plan mode on", "accept edits on", ...)
//     in the terminal bytes — the same strings each screen used to scan (shared/permission-mode-detect.ts);
//   - /model <alias> and /compact, from what a screen TYPED into the terminal (the computer is the one that writes those bytes);
//   - "Conversation cleared", from the SessionStart hook's `source: "clear"` (Claude Code's own field, not terminal text).
//
// Cards a terminal shows and the "may be stuck" reading are found by main/session-screens.ts (the computer's own copy of each terminal) and
// published through this class, so there is one writer of each.
//
// Electron-free and injected, like publish.ts: tests drive it with a record and a fake publish.
import { randomBytes } from 'crypto';
import type { Publish } from './publish';
import type { BrowserPrompt } from '../shared/browser-types';
import type { SessionRecords } from './session-record';
import { detectPermissionMode, detectAutoRefused } from '../shared/permission-mode-detect';
import type { PermissionMode } from '../shared/types';
/** How much of the previous terminal piece is kept: the footer line (glyph + phrase + escapes) fits well inside it. */
const OUTPUT_TAIL_CHARS = 200;
/** How long after a session's first output Claude Code's "auto is not available" notice is believed. */
const AUTO_REFUSAL_WINDOW_MS = 30_000;
import { claudeAliasForModelId, isPlaceholderModelId } from '../shared/model-ids';
import { IPC } from '../shared/backend-contract';
import { clearDividerId } from '../shared/divider-ids';
import type { PromptCardButton, SessionLiveBody } from '../shared/session-live-types';
import type { InputBlock } from '../shared/cc-input-focus';
import type { ClaudeControlRequest, ClaudeControlResult } from '../shared/claude-control-types';
import type { TranscriptEvent } from '../shared/types';

/** How long after a watcher's mode step the terminal is given to redraw its footer before it is read. */
const MODE_SETTLE_MS = 400;

/** Typed into the terminal as a whole write: `/model opus[1m]` + Enter. A write that is only part of a line never matches. */
const MODEL_COMMAND_RE = /^\/model[ \t]+(\S+)[ \t]*\r?$/;
/** `/compact` with or without focus instructions, SUBMITTED: the Enter is required, so text pasted without it starts nothing (review fix, R5-4a). */
const COMPACT_COMMAND_RE = /^\/compact(?:[ \t][^\r\n]*)?\r$/;
/** `/clear` (or its aliases) submitted. */
const CLEAR_COMMAND_RE = /^\/(?:clear|reset|new)[ \t]*\r$/;
/** How long the host waits for Claude Code's own SessionStart `source: "clear"` before drawing the divider itself. */
const CLEAR_HOOK_WAIT_MS = 3000;
/** A hook `clear` this soon after the host drew its own is the same clear arriving late. */
const CLEAR_DEDUPE_MS = 15_000;
/**
 * How long after a "Switch model?" pop-up closes the host waits for Claude Code to record the /model command in the transcript. Claude Code writes that
 * line when it RUNS the command (answered "Yes"); a pop-up answered "No, go back" runs nothing, so no line ever comes and the announced switch is taken back.
 */
const MODEL_CONFIRM_WAIT_MS = 3000;
/** Assistant output, a tool or a finished turn means Claude Code is past any menu it was showing (a menu blocks its input). */
const MOVED_ON_TYPES = new Set(['assistant-text', 'tool-use', 'turn-complete']);

/** A compaction with no event of any kind for this long has stopped (the screens' own watchdog used this number). */
export const COMPACT_IDLE_LIMIT_MS = 180_000;
const COMPACT_CHECK_MS = 30_000;

export interface SessionLiveDeps {
  publish: Publish;
  records: Pick<SessionRecords, 'facts' | 'hasPrompt' | 'isCompacting' | 'openPrompts' | 'epochOf' | 'browserAskOf'>;
  /** Is this a Claude Code session? (A native session's host says these things itself; a shell has none.) */
  isClaude(sessionId: string): boolean;
  now?: () => number;
  /** Timers are injectable so a test does not wait three minutes. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void } | unknown;
  clearTimer?: (handle: unknown) => void;
  /** The mode just read from the footer. WHY (2026-11-01 phone test): the session's own info kept the launch guess 'normal', and a
   *  screen that reloads its session list (the phone at start-up or after a reconnect) re-seeded NORMAL from it while Claude Code
   *  said auto; the footer is not redrawn until the next turn, so it stayed wrong. The caller writes the mode back into the info. */
  onModeRead?: (sessionId: string, mode: PermissionMode) => void;
  /** The mode the session's own info holds now: the mode it was started in, then each one read here (onModeRead writes it back). */
  currentMode?: (sessionId: string) => string | undefined;
}

export class SessionLiveFacts {
  private readonly now: () => number;
  private readonly timers = new Map<string, unknown>();
  private readonly lastCompactStart = new Map<string, { id: string; startedAt: number }>();
  private readonly directCompactions = new WeakMap<ClaudeControlRequest, string>();
  /** A typed /clear waiting for the hook, and when a divider was last drawn (the hook arriving late must not draw a second). */
  private readonly clearTimers = new Map<string, unknown>();
  private readonly lastClearAt = new Map<string, number>();
  /** The wait after a "Switch model?" pop-up closed (see inputBlock). */
  private readonly popupTimers = new Map<string, unknown>();
  /** A /model the host announced and has not yet seen confirmed: what to put back if Claude Code refused it. */
  private readonly pendingModel = new Map<string, { alias: string; prev: string | null; at: number; turnStarted: boolean; popup: boolean; confirmed: boolean }>();
  private ids = 0;
  private readonly directReceipts = new Map<string, Set<string>>();
  /** The end of each Claude Code session's last terminal piece (see noteOutput). */
  private readonly outputTails = new Map<string, string>();
  private readonly firstOutputAt = new Map<string, number>();
  /** The wait after a watcher's mode step (see noteModeStepped), one per session. */
  private readonly modeSettle = new Map<string, unknown>();
  /** When a mode step (Shift+Tab) was last typed into each session: a looser mode read off the screen is only kept right after one (persisted-mode.ts). */
  private readonly modeStepAt = new Map<string, number>();
  modeSteppedAt(sessionId: string): number | undefined { return this.modeStepAt.get(sessionId); }
  private readonly stopTargets = new Map<string, { sessionId: string; epoch: string; userUuid: string; accepted?: boolean }>();

  constructor(private readonly deps: SessionLiveDeps) {
    this.now = deps.now ?? Date.now;
  }

  private live(sessionId: string, body: SessionLiveBody): void {
    // WHY `at` on the dividers (sync-fix3 review): a screen that is filled later replays them from the record, and without the time they happened it
    // would stamp them with the moment of the fill.
    // `body.at` wins when the caller knows the real moment (a native clear carries its transcript event's own time, so a replayed one is not stamped "now").
    const stamped = body.kind === 'model-switch' || body.kind === 'clear' ? { ...body, at: body.at ?? this.now() } : body;
    this.deps.publish(sessionId, IPC.SESSION_LIVE, { sessionId, ...stamped });
  }

  /** A deterministic-enough id: unique per session within a run, so a replay of the same event cannot draw a divider twice. */
  private nextId(kind: string): string { return `${kind}-${this.now()}-${++this.ids}`; }

  /**
   * One chunk of a Claude Code session's terminal output. Publishes the mode only when it CHANGED from what the record already holds,
   * so a footer that is redrawn forty times a second is one event, not forty.
   */
  noteOutput(sessionId: string, data: string): void {
    if (!this.deps.isClaude(sessionId)) return;
    // The last bit of the previous piece rides along, so a footer split across two reads is still seen (permission-mode-detect.ts).
    const tail = this.outputTails.get(sessionId) ?? '';
    const joined = tail + data;
    this.outputTails.set(sessionId, joined.slice(-OUTPUT_TAIL_CHARS));
    let mode = detectPermissionMode(joined, tail.length);
    // No footer in this piece, the session is believed to be in auto, and Claude Code just said auto is not
    // available: it has fallen back to its plain mode, which draws no footer (permission-mode-detect.ts).
    // WHY only in a session's first AUTO_REFUSAL_WINDOW_MS (review, 2026-11-10): Claude Code prints the notice as it
    // starts. The same words later are a chat ABOUT auto mode, a quoted file or a test run, and they turned a
    // correct AUTO badge into NORMAL.
    const startedAt = this.firstOutputAt.get(sessionId) ?? this.now();
    this.firstOutputAt.set(sessionId, startedAt);
    const starting = this.now() - startedAt <= AUTO_REFUSAL_WINDOW_MS;
    if (!mode && starting && this.deps.currentMode?.(sessionId) === 'auto' && detectAutoRefused(joined, tail.length)) mode = 'normal';
    if (!mode) return;
    const known = this.deps.records.facts(sessionId)?.permissionMode ?? null;
    if (known === mode) return;
    this.deps.publish(sessionId, IPC.SESSION_PERMISSION_MODE, { sessionId, mode });
    try { this.deps.onModeRead?.(sessionId, mode); } catch { /* bookkeeping only */ }
  }

  /**
   * A mode step (Shift+Tab) was typed into a Claude Code session on behalf of a WATCHING device: once the terminal has settled, read the mode it
   * actually shows and record that.
   * WHY OBSERVE, NOT PREDICT (review fix): the old code worked out the new mode from the last mode this device knew. Two quick steps, an unknown
   * starting mode, or a key swallowed by an open dialog each left the watcher's chip on a mode Claude Code was not in (a wrong permission chip).
   * Claude Code draws no footer for its plain mode, so "a mode footer is on screen" = that mode, "none" = normal. A second step restarts the wait,
   * so only the final screen is read. When something else covers the footer (a dialog, a card, an unreadable screen) nothing is published: a
   * missing update is safe, a wrong one is not.
   */
  noteModeStepped(sessionId: string, observe: () => { covered: boolean; screen: string | null }): void {
    if (!this.deps.isClaude(sessionId)) return;
    this.modeStepAt.set(sessionId, this.now());
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    const earlier = this.modeSettle.get(sessionId);
    if (earlier !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(earlier);
    const handle = set(() => {
      // WHY: clearing a timer does not retract a callback already queued; only the newest wait may publish.
      if (this.modeSettle.get(sessionId) !== handle) return;
      this.modeSettle.delete(sessionId);
      const seen = observe();
      if (seen.covered || seen.screen === null) return;
      const mode: PermissionMode = detectPermissionMode(seen.screen, 0) ?? 'normal';
      const known = this.deps.records.facts(sessionId)?.permissionMode ?? null;
      if (known === mode) return;
      this.deps.publish(sessionId, IPC.SESSION_PERMISSION_MODE, { sessionId, mode });
      try { this.deps.onModeRead?.(sessionId, mode); } catch { /* benign: bookkeeping only, the mode was already published above */ }
    }, MODE_SETTLE_MS);
    this.modeSettle.set(sessionId, handle);
  }

  /**
   * A screen wrote `text` into a Claude Code session's terminal. WHY no divider here any more (2026-10-22): the "Model switched to ..."
   * line is now read from Claude Code's own "Set model to" reply in the transcript (the `model-switch` event), for every way of switching and on reopen.
   */
  noteInput(sessionId: string, text: string): void {
    if (!this.deps.isClaude(sessionId) || typeof text !== 'string') return;
    const model = MODEL_COMMAND_RE.exec(text);
    if (model) { this.modelRequested(sessionId, model[1], true); return; }
    if (COMPACT_COMMAND_RE.test(text)) { this.compactStarted(sessionId); return; }
    if (CLEAR_COMMAND_RE.test(text)) this.clearTyped(sessionId);
  }

  private modelRequested(sessionId: string, requested: string, announce: boolean): void {
    const alias = claudeAliasForModelId(requested);
    if (!alias) return;
    // WHY: a second request must retain the last confirmed model, not an earlier optimistic label.
    const earlier = this.pendingModel.get(sessionId);
    this.pendingModel.set(sessionId, { alias, prev: earlier && !earlier.confirmed ? earlier.prev : (this.deps.records.facts(sessionId)?.model ?? null), at: this.now(), turnStarted: false, popup: false, confirmed: false });
    if (announce) this.live(sessionId, { kind: 'model', model: alias });
  }

  /** A structured request starts no fake terminal input or optimistic model change. */
  directCommandStarted(sessionId: string, request: ClaudeControlRequest): void {
    if (!this.deps.isClaude(sessionId) || request.kind !== 'command') return;
    if (request.command === 'compact') {
      // WHY: the current control request has no public requestId until acceptance. Retain its object identity for delayed refusals.
      const id = (request as ClaudeControlRequest & { requestId?: string }).requestId ?? this.nextId('compact');
      this.directCompactions.set(request, id);
      this.compactStarted(sessionId, id);
    }
    // Cached model switches can still ask in the native menu. Preserve its declined-switch reconciliation.
    if (request.command === 'model' && request.args) this.modelRequested(sessionId, request.args, false);
  }

  /** Capture BEFORE handoff, not when a possibly delayed receipt arrives. */
  directStopTargeted(sessionId: string, requestId: string, userUuid?: string | null): void {
    if (!this.deps.isClaude(sessionId)) return;
    const epoch = this.deps.records.epochOf(sessionId);
    // WHY: the file watcher may lag a whole turn. Only the plugin's exact opening row is safe.
    if (!userUuid || !epoch) return;
    this.stopTargets.set(requestId, { sessionId, epoch, userUuid });
    // WHY: a lost receipt must not grow memory forever; eviction loses completion, never stops different work.
    if (this.stopTargets.size > 512) this.stopTargets.delete(this.stopTargets.keys().next().value!);
  }

  private confirmStop(sessionId: string, requestId: string, userUuid: string): void {
    const target = this.stopTargets.get(requestId);
    if (!target?.accepted || target.sessionId !== sessionId || target.userUuid !== userUuid) return;
    if (target.epoch !== this.deps.records.epochOf(sessionId)) { this.stopTargets.delete(requestId); return; }
    const facts = this.deps.records.facts(sessionId);
    if (!facts?.working || facts.turnUserUuid !== userUuid) return;
    this.stopTargets.delete(requestId);
    this.live(sessionId, { kind: 'stop-confirmed', id: requestId, userUuid, at: this.now() });
  }

  directCommandFinished(sessionId: string, request: ClaudeControlRequest, result: ClaudeControlResult): void {
    if (!this.deps.isClaude(sessionId)) return;
    if (request.kind === 'stop') {
      if (result.status !== 'accepted') return;
      const target = this.stopTargets.get(result.requestId);
      this.stopTargets.delete(result.requestId);
      // WHY: keep the receipt until the exact file row arrives, not until just any next user appears.
      if (!target || target.sessionId !== sessionId || target.epoch !== this.deps.records.epochOf(sessionId)) return;
      target.accepted = true;
      this.stopTargets.set(result.requestId, target);
      this.confirmStop(sessionId, result.requestId, target.userUuid);
      return;
    }
    if (request.kind !== 'command') return;
    if (result.status === 'rejected') {
      if (request.command === 'compact') {
        const id = this.directCompactions.get(request);
        if (id) this.compactEnded(sessionId, 'failed', id);
      }
      return;
    }
    if (result.status === 'unknown' && request.command === 'compact') {
      // WHY: an unconfirmed /compact (Claude's command call threw, e.g. right after Stop) has no summary coming, yet its spinner would
      // run on every screen until the 3-minute idle watchdog. The person already gets the loud "Can't tell if /compact went through"
      // notice; a compaction that did run still shows its own "Conversation compacted" divider when its summary arrives.
      const id = this.directCompactions.get(request);
      if (id) this.compactEnded(sessionId, 'failed', id);
      return;
    }
    if (result.status !== 'accepted') return; // Unknown is not a failed operation (a /compact is handled above).
    const seen = this.directReceipts.get(sessionId) ?? new Set<string>();
    if (seen.has(result.requestId)) return;
    seen.add(result.requestId); this.directReceipts.set(sessionId, seen);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    if (request.command === 'model' && result.model && !isPlaceholderModelId(result.model)) {
      // WHY: a command can return successfully while retaining another model; publish the getter's answer, never its requested alias.
      const actual = claudeAliasForModelId(result.model) ?? result.model;
      this.pendingModel.delete(sessionId); this.clearPopupTimer(sessionId);
      this.live(sessionId, { kind: 'model', model: actual });
    } else if (request.command === 'clear' && result.claudeSessionId) {
      this.noteSessionStart(sessionId, 'clear', result.claudeSessionId);
    }
    // A compact summary remains file-authoritative; its event ends the pending marker, not a guessed receipt.
  }

  /**
   * Claude Code did not take the model switch (a "Switch model?" pop-up was answered No, or the next reply came from a different model): take back what the
   * host announced, so no screen keeps claiming it: the label goes back to the model the session was on. (No divider to take back: it is drawn only from
   * Claude Code's "Set model to" reply, which a declined switch never writes.)
   */
  private rejectModel(sessionId: string): void {
    const pm = this.pendingModel.get(sessionId);
    if (!pm) return;
    this.pendingModel.delete(sessionId);
    this.clearPopupTimer(sessionId);
    if (pm.prev) this.live(sessionId, { kind: 'model', model: pm.prev });
  }

  /**
   * A transcript event for the session. Two jobs, both ending something the host raised:
   *  - a reply from a model other than the one just announced (after the next user message, so the turn that was already running
   *    does not count) means Claude Code refused the switch;
   *  - assistant output, a tool or a finished turn NEWER than an open prompt card means Claude Code is past that menu: the card is dismissed
   *    (a window that reloaded while the menu was up never reports its going away; review fix, R5-4a F2).
   */
  /** Certify only a newly written CC summary for the currently running command.
   * WHY: CC's saved resume summaries have no operation ID. Source time fences
   * old replays; a copy preserves the transcript while every screen gets one ID. */
  prepareTranscript(event: TranscriptEvent): TranscriptEvent {
    if (!this.deps.isClaude(event.sessionId) || event.type !== 'compact-summary' || event.data.operationId) return event;
    const current = this.lastCompactStart.get(event.sessionId);
    const sourceTime = event.data.sourceTimestamp;
    if (!current || typeof sourceTime !== 'number' || !Number.isFinite(sourceTime) || sourceTime <= 0
      || sourceTime < current.startedAt || !this.deps.records.isCompacting(event.sessionId, current.id)) return event;
    return { ...event, data: { ...event.data, operationId: current.id } };
  }

  noteTranscript(sessionId: string, event: unknown): void {
    if (!this.deps.isClaude(sessionId)) return;
    const e = (event ?? {}) as { type?: string; uuid?: string; timestamp?: number; data?: { model?: unknown; parentAgentToolUseId?: unknown; slashCommand?: unknown } };
    if (e.data?.parentAgentToolUseId) return;
    if (e.type === 'compact-summary' && (e.data as { operationId?: string } | undefined)?.operationId === this.lastCompactStart.get(sessionId)?.id) {
      this.disarm(sessionId);
      this.lastCompactStart.delete(sessionId);
    }
    if (e.type === 'user-message' && e.uuid) {
      for (const [id, target] of this.stopTargets) {
        if (target.sessionId === sessionId && target.userUuid === e.uuid) this.confirmStop(sessionId, id, e.uuid);
      }
    }
    const pm = this.pendingModel.get(sessionId);
    if (pm) {
      // Claude Code's "Set model to" reply (the model-switch event) is the confirmation, also for one that waited behind a "Switch model?" pop-up.
      if (e.type === 'model-switch') { pm.confirmed = true; this.clearPopupTimer(sessionId); }
      if (e.type === 'user-message' && !e.data?.slashCommand) pm.turnStarted = true;
      else if (e.type === 'assistant-text' && pm.turnStarted && typeof e.data?.model === 'string' && !isPlaceholderModelId(e.data.model)) {
        const actual = claudeAliasForModelId(e.data.model);
        if (actual && actual !== pm.alias) this.rejectModel(sessionId); else if (actual) this.pendingModel.delete(sessionId);
      }
    }
    if (e.type && MOVED_ON_TYPES.has(e.type) && typeof e.timestamp === 'number') {
      for (const p of this.deps.records.openPrompts(sessionId)) {
        if (e.timestamp > p.at) this.live(sessionId, { kind: 'prompt-dismiss', promptId: p.promptId });
      }
    }
  }

  /**
   * A /clear was typed. Claude Code's SessionStart hook normally says so (noteSessionStart) within a moment; when it has not after
   * CLEAR_HOOK_WAIT_MS (hooks off, a dev instance, a Claude Code that sends no `source`), the host draws the divider itself so the
   * conversation never just stays on screen. A hook that arrives later is recognised as the same clear and draws nothing more.
   */
  private clearTyped(sessionId: string): void {
    if (this.clearTimers.has(sessionId)) return;
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimers.set(sessionId, set(() => {
      this.clearTimers.delete(sessionId);
      this.drawClear(sessionId, this.nextId('clear-typed'));
    }, CLEAR_HOOK_WAIT_MS));
  }

  /**
   * A NATIVE session's durable /clear barrier (the `context-clear` transcript event) was just published. WHY the host says it too (sync-fix6): the
   * "Conversation cleared" line used to come from TWO places depending on the runtime (this record for Claude Code, the transcript event for
   * native), so the buddy, which skipped the event, never showed a native clear live. Now the line is ALWAYS this record's `clear` event; the
   * transcript event only resets the turn. The id is the event's uuid, the same id a history page builds for the same event, so a page read off
   * disk and this live line can never both draw.
   */
  nativeCleared(sessionId: string, uuid: string, at: number): void {
    if (this.deps.isClaude(sessionId) || !uuid) return;
    this.live(sessionId, { kind: 'clear', id: clearDividerId(uuid), at });
  }

  private drawClear(sessionId: string, id: string): void {
    this.lastClearAt.set(sessionId, this.now());
    this.live(sessionId, { kind: 'clear', id });
  }

  /**
   * Claude Code's SessionStart hook fired. `source` is Claude Code's own field (startup | resume | clear | compact):
   * a `clear` is a "Conversation cleared" line on every screen. The id is the NEW conversation's id, so a replayed hook cannot draw two.
   */
  noteSessionStart(sessionId: string, source: unknown, claudeSessionId: unknown): void {
    if (source !== 'clear' || !this.deps.isClaude(sessionId)) return;
    const waiting = this.clearTimers.get(sessionId);
    if (waiting !== undefined) { (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(waiting); this.clearTimers.delete(sessionId); }
    // The host already drew this clear itself (the hook was late): nothing more to say.
    const last = this.lastClearAt.get(sessionId);
    if (waiting === undefined && last !== undefined && this.now() - last < CLEAR_DEDUPE_MS) return;
    this.drawClear(sessionId, clearDividerId(typeof claudeSessionId === 'string' && claudeSessionId ? claudeSessionId : this.nextId('clear')));
  }

  /** WHY: preserve the native host's identity/time rather than mint a second
   * operation while forwarding its lifecycle to all screens. Arrow keeps this bound. */
  readonly noteNativeCompaction = (event: { sessionId: string; phase: 'start' | 'end'; id: string; startedAt?: number; outcome?: 'cancelled' | 'failed' }): void => {
    if (event.phase === 'start') this.compactStarted(event.sessionId, event.id, event.startedAt);
    else this.compactEnded(event.sessionId, event.outcome ?? 'failed', event.id);
  };

  /** The host (native) or this file (Claude Code) began a compaction: draw the spinner everywhere, and watch that it ends. */
  compactStarted(sessionId: string, id: string = this.nextId('compact'), startedAt: number = this.now()): void {
    const previous = this.lastCompactStart.get(sessionId);
    if (previous?.id === id) return; // Duplicate starts do not restart clocks or watchdogs.
    // WHY: a second CC request has not replaced the command already running.
    // Its later refusal must not retire that command's identity or spinner.
    if (this.deps.isClaude(sessionId) && previous && this.deps.records.isCompacting(sessionId, previous.id)) return;
    const operation = { id, startedAt };
    this.lastCompactStart.set(sessionId, operation);
    this.live(sessionId, { kind: 'compact-start', ...operation });
    this.armWatchdog(sessionId);
  }

  /** A compaction ended with no summary line to say so (stopped, refused, failed): the spinner goes. */
  compactEnded(sessionId: string, outcome: 'cancelled' | 'failed', id?: string): void {
    const current = this.lastCompactStart.get(sessionId);
    // WHY: delayed failure/cancel callbacks own only their original operation, including its watchdog.
    if (!current || (id !== undefined && current.id !== id)) return;
    this.disarm(sessionId);
    this.lastCompactStart.delete(sessionId);
    this.live(sessionId, { kind: 'compact-end', id: current.id, outcome });
  }

  /**
   * Activity-aware, like the screens' own watchdog was: it only declares a compaction dead after COMPACT_IDLE_LIMIT_MS with no event at
   * all in the session (a long compaction on a big conversation keeps producing events), and the summary line clears the record's
   * `compacting` fact itself, so this fires only for a compaction that really stopped.
   */
  private armWatchdog(sessionId: string): void {
    this.disarm(sessionId);
    const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    const operation = this.lastCompactStart.get(sessionId);
    const handle = set(() => {
      // WHY: clearing a timer does not retract a callback already queued by the event loop.
      if (this.lastCompactStart.get(sessionId) !== operation) return;
      this.timers.delete(sessionId);
      const f = this.deps.records.facts(sessionId);
      if (!f) return;
      // `compacting` lives in the record: only a correlated summary or terminal lifecycle can clear this identified operation.
      if (!this.deps.records.isCompacting(sessionId, operation?.id)) return;
      if (this.now() - f.lastActivityAt >= COMPACT_IDLE_LIMIT_MS) { this.compactEnded(sessionId, 'failed', operation?.id); return; }
      this.armWatchdog(sessionId);
    }, COMPACT_CHECK_MS);
    this.timers.set(sessionId, handle);
  }

  private disarm(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(t);
    this.timers.delete(sessionId);
  }

  /** The session ended: nothing left to watch. */
  forget(sessionId: string): void {
    this.directReceipts.delete(sessionId);
    this.outputTails.delete(sessionId);
    const ms = this.modeSettle.get(sessionId);
    if (ms !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(ms);
    this.modeSettle.delete(sessionId);
    this.modeStepAt.delete(sessionId);   // WHY: one entry per chat that ever pressed Shift+Tab, kept for the app's whole life otherwise
    this.firstOutputAt.delete(sessionId);
    for (const [id, target] of this.stopTargets) if (target.sessionId === sessionId) this.stopTargets.delete(id);
    this.disarm(sessionId);
    const w = this.clearTimers.get(sessionId);
    if (w !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(w);
    this.clearTimers.delete(sessionId); this.lastClearAt.delete(sessionId); this.pendingModel.delete(sessionId); this.clearPopupTimer(sessionId);
    this.lastCompactStart.delete(sessionId);
  }

  /**
   * The computer's own reading of a terminal (main/session-screens.ts) found a card (usage limit, trust folder, resume ...). The host publishes it
   * ONCE, as a numbered event every screen draws in the same place; a screen that opens later is handed the cards still open (record.liveFill).
   * (Until R5-4b a computer window or a phone read the terminal and REPORTED the card; nothing outside the host can put a card in front of the
   * person at the computer any more.)
   */
  showPrompt(sessionId: string, card: { promptId: string; title: string; description?: string; buttons: PromptCardButton[]; defaultIndex?: number }): void {
    // One card per question: the same promptId, or another card with the same title, is already up.
    if (this.deps.records.hasPrompt(sessionId, card.promptId) || this.deps.records.openPrompts(sessionId).some((p) => p.title === card.title)) return;
    // Destin, watching deck W-13: full parity. The id above is made from the options' words, so two different showings can share it; the instance token names THIS one, and an answer from another device must carry it.
    this.live(sessionId, { kind: 'prompt-show', ...card, instance: randomBytes(12).toString('hex') });
  }

  /** The Browser's card for this conversation changed (main/ipc/browser.ts reports every Browser state push). Published only when the card
   *  itself changes, so the Browser's frequent state pushes (tabs, loading) are not each a numbered event. */
  browserAsk(sessionId: string, prompt: BrowserPrompt | null): void {
    const shown = this.deps.records.browserAskOf(sessionId);
    if ((shown?.id ?? null) === (prompt?.id ?? null)) return;
    this.live(sessionId, { kind: 'browser-ask', prompt });
  }

  /** A running workflow's progress changed (main/workflow-watcher.ts reports only changes). One numbered event every screen draws. */
  workflow(sessionId: string, toolUseId: string, progress: import('../shared/workflow-plan').WorkflowProgress): void {
    this.live(sessionId, { kind: 'workflow', toolUseId, progress });
  }

  /** The menu a card was drawn for has left the terminal. A card that is not open says nothing new. */
  dismissPrompt(sessionId: string, promptId: string): void {
    if (!this.deps.records.hasPrompt(sessionId, promptId)) return;
    this.live(sessionId, { kind: 'prompt-dismiss', promptId });
  }

  /**
   * What holds a Claude Code session's keyboard changed (main/session-screens.ts is the only caller): a pop-up, another mode that takes typing, or
   * `null` for Claude Code's own message box. Published as a numbered event so a phone's chat gate refuses the same sends the computer's window does.
   */
  inputBlock(sessionId: string, block: InputBlock | null): void {
    this.live(sessionId, { kind: 'input-block', block });
    // WHY (2026-10-02, one-core sync-fix1): this is how a declined switch is noticed. The old reader scanned the WHOLE terminal screen for refusal words, and the
    // screen holds the conversation too: a chat that merely said "the model was not found" made every /model lose its label (Destin's missing divider, twice).
    // Now only two anchored facts count: a "Switch model?" pop-up that came and went with no /model line in the transcript, and a reply from another model.
    const pm = this.pendingModel.get(sessionId);
    if (!pm || pm.confirmed) return;
    if (block && block.kind === 'popup' && /^Switch model\?/i.test(block.heading)) { pm.popup = true; this.clearPopupTimer(sessionId); return; }
    if (!block && pm.popup) {
      this.clearPopupTimer(sessionId);
      const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
      this.popupTimers.set(sessionId, set(() => {
        this.popupTimers.delete(sessionId);
        const now = this.pendingModel.get(sessionId);
        if (now && !now.confirmed) this.rejectModel(sessionId);
      }, MODEL_CONFIRM_WAIT_MS));
    }
  }

  private clearPopupTimer(sessionId: string): void {
    const h = this.popupTimers.get(sessionId);
    if (h === undefined) return;
    (this.deps.clearTimer ?? ((x: unknown) => clearTimeout(x as NodeJS.Timeout)))(h);
    this.popupTimers.delete(sessionId);
  }

  /** The computer's "may be stuck" reading changed for a Claude Code turn (the only writer of it; see session-screens.ts). */
  attention(sessionId: string, state: 'ok' | 'stuck'): void {
    this.live(sessionId, { kind: 'attention', state });
  }
}
