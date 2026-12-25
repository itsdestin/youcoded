// Runs the slash commands that have a REAL native-runtime implementation.
//
// The slash-command dispatcher stays provider-agnostic: it names a `nativeAction`, and this is
// the harness side, shared by InputBar, the command drawer and App's skill prompt. Every
// outcome either succeeds or explains itself: nothing is dropped silently.
import type React from 'react';
import { getCapabilities } from '../platform';
import { isClaudeCode } from '../../shared/session-capabilities';
import type { ChatAction } from './chat-types';
import type { NativeSlashAction, DispatcherResult } from './slash-command-dispatcher';
import { clearMarkerIds, type SessionChatState } from './chat-types';
import { clearChatNotice } from './chat-notice-store';
import { refusedWhileDisconnected } from './not-connected';
import { announceFailed } from '../utils/announce';
import { raiseBusy, raiseNotice, raiseNotRunning, raiseWhichSkill, raiseCommandNotHere, browseSkillsAction } from './raise-notice';
import { busyWith, notRunning, CONTINUE_REFUSED, NOTHING_TO_COMPACT, NOTHING_OLDER_TO_SUMMARISE, MESSAGE_UNSURE, MESSAGES_WAITING, NOT_AN_INSTALLED_SKILL, SKILL_UNREADABLE, skillAmbiguous, skillFailed, commandUnreadable, builtInDownloading } from '../utils/notice-words';
import { isBundledSkill } from '../../shared/bundled-plugins';

// Only these two failure reasons have their own sentence. Can't-do-now refusals are strip
// notices; a failed compact or clear is a card in the chat. Never guess a cause
// (docs/error-message-standards.md).
const COMPACT_KNOWN_WHY = { 'summary-failed': true, 'interrupted': true } as const;

/** Stop for a built-in assistant chat (the Stop button on a "still working" notice). */
const stopTurn = (sessionId: string): void => { window.claude.native.interrupt(sessionId); };

export interface NativeActionDeps {
  sessionId: string;
  dispatch: React.Dispatch<ChatAction>;
  /** Reads a chat's state, so a "still working" notice knows when the reply ends. */
  getSession?: (sessionId: string) => SessionChatState | undefined;
  /** Older hosts only: capture the screen's pending card before awaiting IPC. */
  compactionOperationId?: string;
  /** A skill that failed to start has since started from its notice's own button. */
  onRetried?: () => void;
  /** What to say when there is nothing to summarise, where the /compact wording would not fit. */
  nothingToCompact?: string;
}

/** Runs a native slash action; never throws. True when it did something. */
export async function runNativeSlashAction(
  action: NativeSlashAction,
  { sessionId, dispatch, getSession, compactionOperationId, onRetried, nothingToCompact }: NativeActionDeps,
): Promise<boolean> {
  if (action.kind === 'clear') return runNativeClear({ sessionId, dispatch, getSession });
  if (action.kind === 'invoke-skill') return runNativeSkill(action.skill, action.args, { sessionId, getSession, onRetried });
  if (action.kind !== 'compact') return false;

  const hostOwned = getCapabilities().sessionRecord;
  let unknown = false;
  let result: { ok: true } | { ok: false; reason: string; detail?: string };
  try {
    result = await window.claude.native.compact(sessionId, action.focus);
  } catch (err: any) {
    unknown = !!err?.outcomeUnknown;
    // Keep the real error text.
    result = { ok: false, reason: 'error', detail: err?.message ?? String(err) };
  }

  if (result.ok) {
    // Nothing to dispatch: the `compact-summary` event becomes COMPACTION_COMPLETE; a second
    // one would insert the marker twice.
    return true;
  }

  // Clear the optimistic spinner or a refused compaction spins forever; a Stop drops it
  // silently. Record-capable hosts own this cleanup.
  if (!hostOwned) dispatch(result.reason === 'interrupted'
    ? { type: 'COMPACTION_CANCELLED', sessionId, operationId: compactionOperationId }
    : {
      type: 'COMPACTION_COMPLETE',
      sessionId,
      operationId: compactionOperationId,
      markerId: `compact-failed-${Date.now()}`,
      afterContextTokens: null,
      aborted: true,
    });
  // Connection dropped: the computer may still be compacting, so no failure card.
  if (unknown) return false;

  // Can't-do-now refusals go to the chat's strip.
  if (result.reason === 'turn-in-flight') { raiseBusy(sessionId, 'compact-busy', busyWith('summarize'), { getSession, stop: () => stopTurn(sessionId) }); return false; }
  if (result.reason === 'nothing-to-compact') { raiseNotice(sessionId, 'warn', 'compact-nothing', nothingToCompact ?? NOTHING_TO_COMPACT); return false; }
  if (result.reason === 'not-live') { raiseNotRunning(sessionId, 'compact-not-live', notRunning('summarize'), getSession); return false; }
  // The command is already in the chat, so its failure shows there as a card.
  const why = (COMPACT_KNOWN_WHY as Record<string, true>)[result.reason] ? (result.reason as 'summary-failed' | 'interrupted') : undefined;
  dispatch({ type: 'CONTROL_FAILURE_CARD', sessionId, op: 'compact', ...(why ? { why } : {}), ...(!why && result.detail ? { detail: result.detail } : {}) });
  return false;
}


/**
 * /clear for a native session: a context barrier, not a deletion (the log keeps every line).
 * The dispatcher raises no optimistic CLEAR_TIMELINE here: a cleared timeline cannot be
 * restored (seenUuids dedups a replay), so the UI clears when `context-clear` comes back.
 */
async function runNativeClear({ sessionId, dispatch, getSession }: Omit<NativeActionDeps, 'compactionOperationId'>): Promise<boolean> {
  let result: { ok: true } | { ok: false; reason: string; detail?: string };
  const clears = () => clearMarkerIds(getSession?.(sessionId)?.timeline ?? []);
  const clearsBefore = clears();
  try {
    result = await window.claude.native.clear(sessionId);
  } catch (err: any) {
    // The request went out and only the answer is missing: the card says nobody knows, and goes
    // if the "cleared" line arrives (CLEAR_TIMELINE).
    if (err?.outcomeUnknown) {
      if (clears().some((id) => !clearsBefore.includes(id))) return true;
      dispatch({ type: 'CONTROL_FAILURE_CARD', sessionId, op: 'clear', why: 'unanswered', clearsBefore });
      return false;
    }
    result = { ok: false, reason: 'error', detail: err?.message ?? String(err) };
  }

  if (result.ok) return true;

  if (result.reason === 'turn-in-flight') { raiseBusy(sessionId, 'clear-busy', busyWith('clear'), { getSession, stop: () => stopTurn(sessionId) }); return false; }
  if (result.reason === 'not-live') { raiseNotRunning(sessionId, 'clear-not-live', notRunning('clear'), getSession); return false; }
  dispatch({ type: 'CONTROL_FAILURE_CARD', sessionId, op: 'clear', ...(result.detail ? { detail: result.detail } : {}) });
  return false;
}

/** Try again / Keep going. The computer refuses while the chat is starting or already working, so say so. */
export async function continueTurn(sessionId: string): Promise<void> {
  if (refusedWhileDisconnected()) return;
  let ran: boolean | undefined;
  // benign: no answer means the reply may be running, and the chat shows it if so.
  try { ran = await window.claude.native.continueTurn(sessionId); } catch { return; }
  if (ran === false) raiseNotice(sessionId, 'warn', 'continue-refused', CONTINUE_REFUSED);
}

/** "Summarise and continue" on the too-long card: compact as /compact does (every refusal is said), then run
 *  the model again on what is left. */
export async function summariseAndContinue(deps: NativeActionDeps): Promise<void> {
  if (refusedWhileDisconnected()) return;
  const ok = await runNativeSlashAction({ kind: 'compact' }, { ...deps, nothingToCompact: NOTHING_OLDER_TO_SUMMARISE });
  if (ok) await continueTurn(deps.sessionId);
}

const restartingFor = new Set<string>();

/** "Restart engine" on the local-engine card: restart it, then run the model again. */
export async function restartEngineAndContinue(sessionId: string): Promise<void> {
  // The card stays up while the engine boots: a second press must not run the model twice.
  if (restartingFor.has(sessionId) || refusedWhileDisconnected()) return;
  restartingFor.add(sessionId);
  try {
    await window.claude.engine.restart();
  } catch (err) {
    announceFailed('restart the local engine', err);
    return;
  } finally {
    restartingFor.delete(sessionId);
  }
  await continueTurn(sessionId);
}

/** More buttons than this would not fit the strip; past it the sentence naming the choices is shown instead. */
const MAX_WHICH_CHOICES = 4;
/** Full ids of installed skills whose bare name is `name` (plugin:name). Empty when the list can't be read. */
async function sameNamedSkillIds(name: string): Promise<string[]> {
  try {
    const all: Array<{ id: string }> = (await window.claude.skills.list()) ?? [];
    return all.map((s) => s.id).filter((id) => id.slice(id.lastIndexOf(':') + 1) === name);
  } catch { return []; }
}

/** Loads a skill as one turn. Works on every model; the Skill tool is withheld from small windows. */
async function runNativeSkill(
  skill: string,
  args: string | undefined,
  deps: Omit<NativeActionDeps, 'dispatch' | 'compactionOperationId'>,
): Promise<boolean> {
  const { sessionId, getSession, onRetried } = deps;
  let result: { ok: true } | { ok: false; reason: string; detail?: string; file?: string };
  try {
    result = await window.claude.native.invokeSkill(sessionId, skill, args);
  } catch (err: any) {
    // The answer is what went missing: the skill may be running, so no "Couldn't run" and no Try again.
    if (err?.outcomeUnknown) { raiseNotice(sessionId, 'warn', 'skill-unsure', MESSAGE_UNSURE); return false; }
    // Keep the real error text.
    result = { ok: false, reason: 'error', detail: err?.message ?? String(err) };
  }

  if (result.ok) return true;

  // A command file that needs Claude Code's own shell lines is a command that isn't here, not a missing skill.
  if (result.reason === 'not-a-skill' && result.detail === 'claude-code-only') { raiseCommandNotHere(sessionId, `/${skill}`); return false; }
  // Clear this failure notice when a retry succeeds; the key spares any newer one.
  const retryFor = (key: string) => ({ label: 'Try again', primary: true, onClick: () => { void runNativeSkill(skill, args, deps).then((ok) => { if (ok) { clearChatNotice(sessionId, key); onRetried?.(); } }); } });
  // A built-in can't be browsed for: it is on its way.
  if (result.reason === 'not-a-skill' && isBundledSkill(skill)) { raiseNotice(sessionId, 'warn', 'skill-downloading', builtInDownloading(skill), { actions: [retryFor('skill-downloading')] }); return false; }
  // 'not-a-skill' covers an uninstalled skill and a Claude Code command with no equivalent here:
  // one sentence, plus a button to go and install one.
  switch (result.reason) {
    case 'not-a-skill': raiseNotice(sessionId, 'warn', 'skill-not-a-skill', NOT_AN_INSTALLED_SKILL, { actions: [browseSkillsAction()] }); return false;
    case 'turn-in-flight': raiseBusy(sessionId, 'skill-busy', busyWith('start a skill'), { getSession, stop: () => stopTurn(sessionId) }); return false;
    case 'messages-waiting': raiseNotice(sessionId, 'warn', 'skill-waiting', MESSAGES_WAITING); return false;
    case 'not-live': raiseNotRunning(sessionId, 'skill-not-live', notRunning('run the skill in'), getSession); return false;
  }
  // The person's own command file: name it and the real error. Reinstalling would not help.
  if (result.reason === 'unreadable' && result.file) { raiseNotice(sessionId, 'error', 'command-unreadable', commandUnreadable(skill, result.file, result.detail), { actions: [retryFor('command-unreadable')] }); return false; }
  if (result.reason === 'unreadable') { raiseNotice(sessionId, 'error', 'skill-unreadable', SKILL_UNREADABLE, { actions: [retryFor('skill-unreadable')] }); return false; }
  // Two skills with one name: offer them as buttons when the installed list can name them.
  if (result.reason === 'ambiguous') {
    const ids = await sameNamedSkillIds(skill);
    if (ids.length >= 2 && ids.length <= MAX_WHICH_CHOICES) {
      raiseWhichSkill(sessionId, skill, ids, (fullId) => { void runNativeSkill(fullId, args, deps).then((ok) => { if (ok) onRetried?.(); }); });
      return false;
    }
  }
  // Only the ambiguity detail is shown; other detail is technical text for the console.
  if (result.reason === 'ambiguous' && result.detail) { raiseNotice(sessionId, 'error', 'skill-error-detail', skillAmbiguous(skill, result.detail)); return false; }
  if (result.detail) console.warn(`[skill] /${skill} failed:`, result.reason, result.detail);
  raiseNotice(sessionId, 'error', 'skill-failed', skillFailed(skill), { actions: [retryFor('skill-failed')] });
  return false;
}

/** Where a dispatcher result goes for this provider. `nativeAction` is checked before
 *  `handled`: /skill-name rides the unhandled branch so Claude Code still gets it. */
export type SlashRoute =
  | { via: 'native'; action: NativeSlashAction }
  | { via: 'pty'; text: string }
  /** Fully handled in the renderer; nothing further to do. */
  | { via: 'none' }
  /** Would have gone to a PTY, but there is none: the caller says so. */
  | { via: 'none-native-no-pty'; command: string }
  /** Not a command we handle: the caller sends the text as a normal message. */
  | { via: 'passthrough' };

export function routeSlashResult(provider: string | undefined, result: DispatcherResult): SlashRoute {
  // Only native and Claude Code (or no provider) are routed by name.
  const isNative = provider === 'native';
  // A shell's PTY is the user's shell: command text is reported unavailable, never typed in.
  const noClaudeCode = isNative || !isClaudeCode(provider);

  // Before the `handled` check: see above.
  if (isNative && result.nativeAction) return { via: 'native', action: result.nativeAction };
  // Antigravity: only Compact and Clear are ours; any other /name reaches agy as typed.
  if (provider === 'antigravity' && (result.nativeAction?.kind === 'compact' || result.nativeAction?.kind === 'clear')) return { via: 'native', action: result.nativeAction };
  if (!result.handled) return { via: 'passthrough' };
  if (result.alsoSendToPty) {
    // No PTY and no harness equivalent: tell the caller.
    if (noClaudeCode) return { via: 'none-native-no-pty', command: result.alsoSendToPty.trim() };
    return { via: 'pty', text: result.alsoSendToPty };
  }
  return { via: 'none' };
}
