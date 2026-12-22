import { ChatAction, ChatState } from '../chat-types';
import { SubagentSegment, SpecialistNote, SpecialistRunView } from '../../../shared/types';
import { specialistFacts } from '../native-run-facts';
import { nativeCommandFromRun, putCommand } from '../background-commands';
import { stableStringify, findSpecialistCard, insertByTime } from './shared';

// Reducer cases for records of background commands and helpers, which arrive apart from the transcript.

/** The run view MINUS its ordering stamp. ROADMAP L259: `seq` changes on every
 *  projection by design, so it must not take part in the "did anything
 *  actually change" comparison that absorbs a delivery cycle's four
 *  byte-identical pushes. */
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
      // Background Bash (G-1): the run record lands on the Bash card that
      // started it, keyed by toolUseId. The card must already exist (the tool
      // use precedes every run event); a record for an unknown card is parked (D1).
      const session = next.get(action.sessionId);
      if (!session) return state;
      const card = session.toolCalls.get(action.run.toolUseId);
      // The background-command list takes the run whether or not its card is loaded
      // (audit D1 + the new Background chip). putCommand returns the SAME record for a
      // tail-only update, so streaming output does not redraw the chip.
      const backgroundCommands = putCommand(session.backgroundCommands, nativeCommandFromRun(action.run, card));
      if (!card) {
        // D1: PARK it (latest per toolUseId) like a specialist run, instead of dropping it —
        // a card on an older page used to never learn its command had ended.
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
      // Specialists 1c: the ledger record lands on the launching Task card.
      // A record for a card that is not on screen YET is PARKED (latest per
      // helper) and applied when the card appears — see
      // applyParkedSpecialistRuns for why dropping it lost a helper's notes.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A resumed child's LIVE run is carried by the resume call's card (activeToolCallId, set by the
      // native host); the original hire card keeps the record too (below). Hosts that send no such
      // fact fall back to parentToolCallId, exactly as before.
      const activeId = specialistFacts(action.run).activeToolCallId;
      const cardId = findSpecialistCard(session.toolCalls, {
        parentToolCallId: activeId && session.toolCalls.has(activeId) ? activeId : action.run.parentToolCallId,
        childId: action.run.childId,
      });
      if (!cardId) {
        const held = session.parkedSpecialistRuns?.get(action.run.childId);
        // Same straggler rule as below: keep the newer of two stamped records.
        if (held && held.seq !== undefined && action.run.seq !== undefined && action.run.seq <= held.seq) return state;
        const parked = new Map(session.parkedSpecialistRuns);
        parked.set(action.run.childId, action.run);
        next.set(action.sessionId, { ...session, parkedSpecialistRuns: parked });
        return next;
      }
      const card = session.toolCalls.get(cardId)!;
      // Task 11 short-circuit: the delivery bookkeeping (claim / mark-
      // attempted / confirm / release) legitimately rewrites the ledger
      // record and fires the change listener on EVERY step of that cycle,
      // but toRunView (main process) strips those delivery-only fields before
      // it ever reaches here — so one delivery cycle can push up to four
      // byte-identical views. Absorb them here (reducer), not at the emit
      // path, by comparing the incoming view to what the card already holds
      // and returning the SAME state object when nothing actually changed.
      // stableStringify (key-order-independent) is this file's existing
      // idiom for structural comparison — reused rather than adding a deps.
      //
      // ROADMAP L259: `seq` is bumped on EVERY projection, so it must be
      // excluded from that structural comparison or the short-circuit above
      // would never fire again. It is compared separately, just below.
      if (card.specialistRun && stableStringify(withoutSeq(action.run)) === stableStringify(withoutSeq(card.specialistRun))) {
        return state;
      }
      // ROADMAP L259: every push overwrites the WHOLE run record, and until
      // now the reducer applied whichever arrived LAST — so a stale
      // specialists:event landing after a newer one for the same run (a
      // replay-then-live race, or a slow IPC hop) could revert a card that
      // already read "completed" back to "running", with nothing later to
      // correct it. `seq` is monotonic per projection, so an incoming view
      // that is not strictly newer than what the card holds is a straggler.
      // Both sides must carry a stamp: a card replayed from a build without
      // one cannot be ordered, and refusing an update there would freeze it.
      // B2 (audit): a RESUMED child restarts the same ledger row (running, startedAt reset).
      // That is a NEWER RUN, whatever its stamp says — the host's stamp counter restarts with
      // the host, and refusing the update would freeze the card on the finished first run.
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
      // B2: the first run's delivered report is not the resumed run's. Dropped when the child
      // starts again, or when the run now shown began after that report was delivered; the
      // resumed run's own report lands later through the normal fold.
      const { specialistReport: priorReport, ...cardNoReport } = card;
      const staleReport = !!priorReport && (newerRun || (action.run.status === 'running' && card.specialistRun?.status !== 'running')
        || priorReport.timestamp < action.run.startedAt);
      toolCalls.set(cardId, {
        ...(staleReport ? cardNoReport : card),
        specialistRun: action.run,
        agentId: card.agentId ?? action.run.childId,
        agentType: card.agentType ?? action.run.agentType,
        // Task 10: notes moved from a dedicated steer action onto the run
        // record itself (spec: one 'run' event, no separate 'note' kind). The
        // ledger always sends the FULL notes list, so this rebuilds the
        // Activity-trail 'note' segments from it rather than appending one at
        // a time — reconcileNoteSegments skips any note already present.
        subagentSegments: reconcileNoteSegments(card.subagentSegments, action.run.notes, action.run.childId),
      });
      // The original hire card keeps the run record too when the live run sits on a resume call's
      // card: its Activity and status stay truthful, and `reportStale` (from the host) lets it
      // show the earlier report as earlier instead of reading Failed from it.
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
