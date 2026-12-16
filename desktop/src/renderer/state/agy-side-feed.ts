// agy-side-feed.ts — turns one `agy:side-update` push into what the screen draws: the side store (usage, commands, mode) and, for the two updates
// that read as a note in the chat, one quiet existing-style system note (SystemMarker). Pure of React so a test can drive it.
import type { AgySideUpdateEvent } from '../../shared/agy-side-update';
import type { ChatAction } from './chat-types';
import type { CommandEntry } from '../../shared/types';
import { applyAgySideUpdate } from './agy-side-store';

/** Fired by the drawer when an Antigravity command is chosen; the message box (InputBar) of that chat sends it, or fills it for the person to finish. */
export const AGY_COMMAND_EVENT = 'youcoded:agy-command';

/** "Restored 12 earlier messages (3 older ones left out)" — only the two counts main sent. No history is replayed. */
export function contextRestoredLabel(included: number, omitted: number): string {
  const noun = (n: number) => `${n} earlier message${n === 1 ? '' : 's'}`;
  return omitted > 0
    ? `Conversation context restored from ${noun(included)} (${omitted} older left out)`
    : `Conversation context restored from ${noun(included)}`;
}

/** Says what happened and nothing more: the form's contents are exactly what could not be read. */
export const QUESTION_SKIPPED_LABEL = 'Antigravity asked a question YouCoded could not show, so it was skipped';

/** The plan as one line, in agy's own words: "Plan: first step · second step". An empty plan says nothing. */
export function planLabel(entries: ReadonlyArray<{ content?: string }>): string | null {
  const steps = entries.map((e) => (e.content ?? '').trim()).filter(Boolean);
  return steps.length ? `Plan: ${steps.join(' · ')}` : null;
}

export function handleAgySideUpdate(e: AgySideUpdateEvent, dispatch: (a: ChatAction) => void, now: () => number = Date.now): void {
  applyAgySideUpdate(e);
  const u = e.update;
  if (u.kind === 'context-restored') {
    // WHY a fresh id each time: a second restore (a later resume) is a second fact, not an edit of the first.
    dispatch({ type: 'AGY_NOTE', sessionId: e.sessionId, markerId: `agy-restored-${now()}`, timestamp: now(), label: contextRestoredLabel(u.included, u.omitted) });
  } else if (u.kind === 'message-undelivered') {
    // WHY: main stamps the user's line when it WRITES the request, so a refusal must take that bubble back. The send's own answer ('not-sent')
    // keeps the draft and says so in the strip (retainFailedOutgoing / reportSendFailure), so the words are never lost and never shown twice.
    dispatch({ type: 'USER_LINE_RETRACTED', sessionId: e.sessionId, uuid: u.uuid });
  } else if (u.kind === 'question-skipped') {
    // A fresh id each time, like a restore: each skipped question is its own fact.
    dispatch({ type: 'AGY_NOTE', sessionId: e.sessionId, markerId: `agy-question-skipped-${now()}`, timestamp: now(), label: QUESTION_SKIPPED_LABEL });
  } else if (u.kind === 'plan') {
    const label = planLabel(u.entries);
    // WHY one id: agy re-sends the whole plan on every change; the note is replaced in place.
    if (label) dispatch({ type: 'AGY_NOTE', sessionId: e.sessionId, markerId: 'agy-plan', timestamp: now(), label });
  }
}

/**
 * The agent's own commands as drawer entries. WHY `filesystem` source: it is the existing "found, not built in" kind (no YouCoded handler); the drawer
 * runs these by sending `/name args` as the prompt text, which agy itself reads - YouCoded never interprets them. `inputHint` marks a command that
 * takes arguments, so the drawer puts `/name ` in the message box for the person to finish instead of sending it bare.
 */
export function agyCommandEntries(commands: ReadonlyArray<{ name: string; description?: string; input?: { hint?: string } }>): Array<CommandEntry & { inputHint?: string }> {
  return commands.map((c) => ({
    name: c.name.startsWith('/') ? c.name : `/${c.name}`,
    description: c.description ?? '',
    source: 'filesystem' as const,
    clickable: true,
    ...(c.input?.hint ? { inputHint: c.input.hint } : {}),
  }));
}
