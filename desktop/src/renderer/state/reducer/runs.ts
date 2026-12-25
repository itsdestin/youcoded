import { ChatAction, ChatState } from '../chat-types';
import { SubagentSegment, SpecialistNote, SpecialistRunView } from '../../../shared/types';
import { specialistFacts } from '../native-run-facts';
import { nativeCommandFromRun, putCommand } from '../background-commands';
import { stableStringify, findSpecialistCard, insertByTime } from './shared';

// Reducer cases for records of background commands and helpers, which arrive apart from the transcript.

/** Without `seq`, which changes on every projection and must not count as a change. */
function withoutSeq(run: SpecialistRunView): Omit<SpecialistRunView, 'seq'> {
  const { seq: _seq, ...rest } = run;
  return rest;
}

function reconcileNoteSegments(
  existing: SubagentSegment[] | undefined,
  notes: SpecialistNote[] | undefined,
  childId: string,
): SubagentSegment[] | undefined {
  if (!notes || notes.length === 0) return existing;
  const known = new Set((existing ?? []).filter(s => s.type === 'note').map(s => s.id));
  let segs = existing;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const id = `sa-note-${childId}-${i}`;
    if (known.has(id)) continue;
    const seg: SubagentSegment = { type: 'note', id, content: note.text, from: note.from, timestamp: note.at };
    const list = [...(segs ?? [])];
    insertByTime(list, seg);
    segs = list;
    known.add(id);
  }
  return segs;
}

export function runCases(state: ChatState, action: ChatAction, next: ChatState): ChatState | undefined {
  switch (action.type) {
    case 'SHELL_RUN_CHANGED': {
      // A Bash run record lands on its card; with no card yet it is parked.
      const session = next.get(action.sessionId);
      if (!session) return state;
      const card = session.toolCalls.get(action.run.toolUseId);
      // The background list takes it either way. putCommand returns the same record for a
      // tail-only update, so streaming output does not redraw the chip.
      const backgroundCommands = putCommand(session.backgroundCommands, nativeCommandFromRun(action.run, card));
      if (!card) {
        // Parked (latest per toolUseId): the card may be on an older page.
        const held = session.parkedShellRuns?.get(action.run.toolUseId);
        if (held && held.status === action.run.status && held.exitCode === action.run.exitCode && held.stopReason === action.run.stopReason
            && backgroundCommands === session.backgroundCommands) return state;
        const parkedShellRuns = new Map(session.parkedShellRuns);
        parkedShellRuns.set(action.run.toolUseId, action.run);
        next.set(action.sessionId, { ...session, parkedShellRuns, backgroundCommands });
        return next;
      }
      const toolCalls = new Map(session.toolCalls);
      toolCalls.set(card.toolUseId, { ...card, shellRun: action.run });
      next.set(action.sessionId, { ...session, toolCalls, backgroundCommands });
      return next;
    }
    case 'SPECIALIST_RUN_CHANGED': {
      // The record lands on the launching Task card, or is parked until the card appears.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A resumed child's live run sits on the resume call's card (activeToolCallId); hosts
      // without it fall back to parentToolCallId.
      const activeId = specialistFacts(action.run).activeToolCallId;
      const cardId = findSpecialistCard(session.toolCalls, {
        parentToolCallId: activeId && session.toolCalls.has(activeId) ? activeId : action.run.parentToolCallId,
        childId: action.run.childId,
      });
      if (!cardId) {
        const held = session.parkedSpecialistRuns?.get(action.run.childId);
        // Keep the newer of two stamped records, as below.
        if (held && held.seq !== undefined && action.run.seq !== undefined && action.run.seq <= held.seq) return state;
        const parked = new Map(session.parkedSpecialistRuns);
        parked.set(action.run.childId, action.run);
        next.set(action.sessionId, { ...session, parkedSpecialistRuns: parked });
        return next;
      }
      const card = session.toolCalls.get(cardId)!;
      // One delivery cycle pushes up to four identical views (delivery-only fields are
      // stripped); absorb them by returning the same state. `seq` is compared separately.
      if (card.specialistRun && stableStringify(withoutSeq(action.run)) === stableStringify(withoutSeq(card.specialistRun))) {
        return state;
      }
      // A stale push must not revert a finished card to running: require a newer `seq` when
      // both have one. A RESUMED child (later startedAt) is a newer run whatever its stamp,
      // since the host's counter restarts with the host.
      const newerRun = !!card.specialistRun && action.run.startedAt > card.specialistRun.startedAt;
      if (
        card.specialistRun
        && !newerRun
        && action.run.seq !== undefined
        && card.specialistRun.seq !== undefined
        && action.run.seq <= card.specialistRun.seq
      ) {
        return state;
      }
      const toolCalls = new Map(session.toolCalls);
      // The first run's delivered report is not the resumed run's.
      const { specialistReport: priorReport, ...cardNoReport } = card;
      const staleReport = !!priorReport && (newerRun || (action.run.status === 'running' && card.specialistRun?.status !== 'running')
        || priorReport.timestamp < action.run.startedAt);
      toolCalls.set(cardId, {
        ...(staleReport ? cardNoReport : card),
        specialistRun: action.run,
        agentId: card.agentId ?? action.run.childId,
        agentType: card.agentType ?? action.run.agentType,
        // The ledger sends the full note list; rebuild the Activity 'note' segments from it.
        subagentSegments: reconcileNoteSegments(card.subagentSegments, action.run.notes, action.run.childId),
      });
      // The original hire card keeps the record too, so its Activity and status stay true.
      const origId = action.run.parentToolCallId;
      const orig = origId !== cardId ? toolCalls.get(origId) : undefined;
      if (orig) toolCalls.set(origId, { ...orig, specialistRun: action.run, agentId: orig.agentId ?? action.run.childId, agentType: orig.agentType ?? action.run.agentType });
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    default:
      return undefined;
  }
}
