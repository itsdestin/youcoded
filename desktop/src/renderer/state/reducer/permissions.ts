import { ChatAction, ChatState } from '../chat-types';
import { SubagentSegment, ToolCallState, type PasswordAsk } from '../../../shared/types';
import { answerStep, reannounced, reconcileAnswers } from '../permission-answer';
import { nextGroupId, stableStringify, getOrCreateTurn, findSpecialistCard } from './shared';

// Reducer cases for asks on tool cards (permission, admin password) and how each is settled.

/** Patches a nested ask (by requestId) inside every Task card; null when none holds it. */
function patchNestedAsk(
  toolCalls: Map<string, ToolCallState>,
  requestId: string,
  patch: (seg: Extract<SubagentSegment, { type: 'tool' }>) => Extract<SubagentSegment, { type: 'tool' }>,
  // Also match a running row a resolution already cleared of this id (a later expiry must reach it).
  matchResolved = false,
): Map<string, ToolCallState> | null {
  for (const [id, tool] of toolCalls) {
    const segs = tool.subagentSegments;
    if (!segs) continue;
    const idx = segs.findIndex(s => s.type === 'tool'
      && (s.requestId === requestId || (matchResolved && s.status === 'running' && s.resolvedRequestId === requestId)));
    if (idx < 0) continue;
    const seg = segs[idx] as Extract<SubagentSegment, { type: 'tool' }>;
    const nextSegs = [...segs];
    nextSegs[idx] = patch(seg);
    const out = new Map(toolCalls);
    out.set(id, { ...tool, subagentSegments: nextSegs });
    return out;
  }
  return null;
}

export function permissionCases(state: ChatState, action: ChatAction, next: ChatState, reduce: (state: ChatState, action: ChatAction) => ChatState): ChatState | undefined {
  switch (action.type) {
    case 'PERMISSION_REQUEST': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // A specialist child's ask nests under the Task card that hired it, never bound by name to one
      // of the PARENT's tools (a consent bug). Unmatched: a synthetic `sa-perm-` segment that the
      // child's tool-use event reclaims.
      if (action.specialist) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.specialist.parentToolCallId,
          childId: action.specialist.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const segs = card.subagentSegments ? [...card.subagentSegments] : [];
          if (segs.some(s => s.type === 'tool' && s.requestId === action.requestId)) return state;
          const wanted = action.input ? stableStringify(action.input) : null;
          let inputIdx = -1;
          let nameIdx = -1;
          for (let i = 0; i < segs.length; i++) {
            const seg = segs[i];
            if (seg.type !== 'tool' || seg.status !== 'running' || seg.toolName !== action.toolName) continue;
            if (nameIdx === -1) nameIdx = i;
            if (wanted !== null && stableStringify(seg.input) === wanted) { inputIdx = i; break; }
          }
          const askFields = {
            status: 'awaiting-approval' as const,
            requestId: action.requestId,
            denyListed: action.denyListed,
            external: action.external,
            floorStop: action.floorStop,
            risk: action.risk,
            checkNote: action.checkNote,
            permissionMode: action.permissionMode,
            chainsHonoured: action.chainsHonoured,
            askedBy: { childId: action.specialist.childId, agentType: action.specialist.agentType, title: action.specialist.title },
          };
          const target = inputIdx >= 0 ? inputIdx : nameIdx;
          if (target >= 0) {
            const seg = segs[target] as Extract<SubagentSegment, { type: 'tool' }>;
            segs[target] = {
              ...seg,
              ...askFields,
              ...(target === nameIdx && inputIdx === -1 && action.input && Object.keys(action.input).length > 0
                ? { input: action.input } : {}),
            };
          } else {
            segs.push({
              type: 'tool',
              id: `sa-perm-${action.requestId}`,
              toolUseId: `sa-perm-${action.requestId}`,
              toolName: action.toolName,
              input: action.input,
              ...askFields,
            });
          }
          const toolCalls = new Map(session.toolCalls);
          toolCalls.set(cardId, { ...card, subagentSegments: segs });
          next.set(action.sessionId, { ...session, toolCalls, attentionState: 'ok' });
          return next;
        }
        // No card to nest under: fall through to the top level rather than lose an answerable ask.
      }

      // Match order: 1. same name AND input (parallel calls of one tool would otherwise show one
      // call's input over another's buttons); 2. first running tool with the same name.
      // No name-agnostic tier: showing one tool on a card that authorizes another is a consent bug.
      // The fallback is the synthetic card below, reclaimed by TRANSCRIPT_TOOL_USE.
      // Pre-scan: most heartbeats are the "already awaiting" no-op; decide before copying the Map.
      for (const tool of session.toolCalls.values()) {
        if (tool.requestId === action.requestId && tool.status === 'awaiting-approval') return state;
      }
      // Already answered on this screen: an older beat must not bring the card back; one after a
      // lost reply means the ask is still open.
      const again = reannounced(session.toolCalls, action.requestId);
      if (again === 'ignore') return state;
      if (again) { next.set(action.sessionId, { ...session, toolCalls: again }); return next; }
      const toolCalls = new Map(session.toolCalls);

      // Repeatable: main re-announces pending asks on a heartbeat, so a lost card heals. Handled
      // before the match loop, which only sees 'running' tools:
      //   • bound and awaiting → return `state` itself (no re-render);
      //   • held by a card in another status → stale: drop the requestId, or a second card would
      //     get the same ask.
      for (const [id, tool] of toolCalls) {
        if (tool.requestId !== action.requestId) continue;
        if (tool.status === 'awaiting-approval') return state;
        toolCalls.set(id, { ...tool, requestId: undefined });
      }

      let inputMatchId: string | null = null;
      let nameMatchId: string | null = null;
      const wantedInput = action.input ? stableStringify(action.input) : null;
      for (const [id, tool] of toolCalls) {
        // A helper's ask never binds to the parent's tools (see above).
        if (action.specialist) break;
        if (tool.status !== 'running') continue;
        if (tool.toolName === action.toolName) {
          if (nameMatchId === null) nameMatchId = id;
          if (wantedInput !== null && tool.input
              && stableStringify(tool.input) === wantedInput) {
            inputMatchId = id;
            break;
          }
        }
      }
      const targetId = inputMatchId ?? nameMatchId;
      let found = false;
      if (targetId !== null) {
        const tool = toolCalls.get(targetId)!;
        toolCalls.set(targetId, {
          ...tool,
          status: 'awaiting-approval',
          requestId: action.requestId,
          // The old "answered elsewhere" note is about a different question.
          answeredElsewhere: undefined,
          resolvedRequestId: undefined,
          // A name-only match carries an earlier call's input: show this request's (AskUserQuestion
          // echoes tool.input.questions back). A missing tool_input arrives as {}: don't blank a card.
          ...(targetId === nameMatchId && inputMatchId === null
              && action.input && Object.keys(action.input).length > 0
                ? { input: action.input } : {}),
          permissionSuggestions: action.permissionSuggestions,
          denyListed: action.denyListed,
          external: action.external,
          floorStop: action.floorStop,
          risk: action.risk,
          checkNote: action.checkNote,
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
          automaticModels: action.automaticModels,
          blockedTools: action.blockedTools,
          ...(action.specialist ? { specialist: action.specialist } : {}),
        });
        found = true;
      }

      if (!found) {

        // The hook beat the transcript: synthetic tool entry.
        const syntheticId = `perm-${action.requestId}`;
        toolCalls.set(syntheticId, {
          toolUseId: syntheticId,
          toolName: action.toolName,
          input: action.input,
          status: 'awaiting-approval',
          requestId: action.requestId,
          permissionSuggestions: action.permissionSuggestions,
          denyListed: action.denyListed,
          external: action.external,
          floorStop: action.floorStop,
          risk: action.risk,
          checkNote: action.checkNote,
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
          automaticModels: action.automaticModels,
          blockedTools: action.blockedTools,
          ...(action.specialist ? { specialist: action.specialist } : {}),
        });

        const groupId = nextGroupId();
        const toolGroups = new Map(session.toolGroups);
        toolGroups.set(groupId, { id: groupId, toolIds: [syntheticId] });

        // Place the synthetic tool group inside an assistant turn
        const filteredTimeline = session.timeline.filter(
          (e) => !(e.kind === 'prompt' && !e.prompt.completed),
        );
        const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn({
          ...session, timeline: filteredTimeline,
        });
        const turn = assistantTurns.get(currentTurnId)!;
        assistantTurns.set(currentTurnId, {
          ...turn,
          segments: [...turn.segments, { type: 'tool-group', groupId }],
        });

        const activeTurnToolIds = new Set(session.activeTurnToolIds);
        activeTurnToolIds.add(syntheticId);
        next.set(action.sessionId, {
          ...session, toolCalls, toolGroups, assistantTurns,
          timeline, currentTurnId, activeTurnToolIds,
          // Chat already renders the approval card — classifier doesn't also need to warn.
          attentionState: 'ok',
        });
        return next;
      }

      // Dismiss any parser-detected PromptCards
      const timeline = session.timeline.filter(
        (e) => !(e.kind === 'prompt' && !e.prompt.completed),
      );

      next.set(action.sessionId, { ...session, toolCalls, timeline, attentionState: 'ok' });
      return next;
    }

    // `toolUseId` names the exact card: no name or input matching.
    case 'PASSWORD_REQUEST': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ask: PasswordAsk = {
        requestId: action.requestId,
        command: action.command,
        ...(action.via ? { via: action.via } : {}),
        ...(typeof action.triesLeft === 'number' ? { triesLeft: action.triesLeft } : {}),
      };

      // A child's own sudo nests under its Task card, whose segments hold the toolUseId.
      if (action.specialist) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.specialist.parentToolCallId,
          childId: action.specialist.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const segs = card.subagentSegments;
          const idx = segs?.findIndex((s) => s.type === 'tool' && s.toolUseId === action.toolUseId) ?? -1;
          if (idx >= 0) {
            const seg = segs![idx] as Extract<SubagentSegment, { type: 'tool' }>;
            // Re-announced on a beat: an unchanged requestId is a no-op.
            if (seg.passwordAsk?.requestId === action.requestId) return state;
            // 'awaiting-approval' marks the row as needing input; readers that include password asks use
            // needsUserAnswer() (specialist-cards.ts).
            const nextSegs = [...segs!];
            nextSegs[idx] = { ...seg, passwordAsk: ask, status: 'awaiting-approval' };
            const toolCalls = new Map(session.toolCalls);
            toolCalls.set(cardId, { ...card, subagentSegments: nextSegs });
            next.set(action.sessionId, { ...session, toolCalls });
            return next;
          }
        }
        // No segment yet: fall through to the top level, which still carries the specialist label.
      }

      const existing = session.toolCalls.get(action.toolUseId);
      if (existing?.passwordAsk?.requestId === action.requestId) return state; // heartbeat no-op
      const toolCalls = new Map(session.toolCalls);
      if (existing) {
        toolCalls.set(action.toolUseId, {
          ...existing,
          passwordAsk: ask,
          // As above: looks and acts like a permission ask.
          status: 'awaiting-approval',
          ...(action.specialist
            ? { specialist: { childId: action.specialist.childId, agentType: action.specialist.agentType, title: action.specialist.title } }
            : {}),
        });
      } else {
        // sudo runs after its tool-use event, so a missing card is a replay edge: drop it rather than
        // invent an empty card.
        return state;
      }
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PASSWORD_RESOLVED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Nested (specialist) segment first.
      for (const [id, tool] of session.toolCalls) {
        const segs = tool.subagentSegments;
        if (!segs) continue;
        const idx = segs.findIndex((s) => s.type === 'tool' && s.passwordAsk?.requestId === action.requestId);
        if (idx < 0) continue;
        const seg = segs[idx] as Extract<SubagentSegment, { type: 'tool' }>;
        const { passwordAsk: _drop, ...rest } = seg;
        const nextSegs = [...segs];
        // Back to 'running', only if this ask still holds the row: a finished command must not revive.
        nextSegs[idx] = (rest.status === 'awaiting-approval' ? { ...rest, status: 'running' } : rest) as typeof seg;
        const toolCalls = new Map(session.toolCalls);
        toolCalls.set(id, { ...tool, subagentSegments: nextSegs });
        next.set(action.sessionId, { ...session, toolCalls });
        return next;
      }

      for (const [id, tool] of session.toolCalls) {
        if (tool.passwordAsk?.requestId !== action.requestId) continue;
        const { passwordAsk: _drop, ...rest } = tool;
        // Same guard as the nested branch above.
        const settled = rest.status === 'awaiting-approval' ? { ...rest, status: 'running' as const } : rest;
        const toolCalls = new Map(session.toolCalls);
        toolCalls.set(id, settled);
        next.set(action.sessionId, { ...session, toolCalls });
        return next;
      }
      return state;
    }

    case 'PERMISSION_RESPONDED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Specialists 1c: the answered ask may be nested in a Task card.
      {
        const nested = patchNestedAsk(session.toolCalls, action.requestId, (seg) => ({
          ...seg, status: 'running', requestId: undefined,
        }));
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }

      const toolCalls = new Map(session.toolCalls);
      // An "answered elsewhere" note is NOT cleared here: every answering device broadcasts this
      // action, and on a watching device the note is true.
      for (const [id, tool] of toolCalls) {
        if (tool.status === 'awaiting-approval' && tool.requestId === action.requestId) {
          // Budget gates (max_steps / doom_loop) have no tool behind them: no result will close the
          // card and endTurn would fail it. Close as 'complete' on any response. Keyed on toolName, not
          // the perm- prefix, which real tools also get.
          const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
          // Its clock starts at the answer: the wait was the person's, not the step's.
          toolCalls.set(id, { ...tool, status: isBudgetGate ? 'complete' : 'running', requestId: undefined, answeredRequestId: action.requestId, startedAt: Date.now() });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    // A phone's instant answer (permission-answer.ts).
    case 'PERMISSION_ANSWER': {
      const session = next.get(action.sessionId);
      const tools = session && answerStep(session.toolCalls, action);
      if (!session || !tools) return state;
      next.set(action.sessionId, { ...session, toolCalls: tools });
      return next;
    }

    case 'PERMISSION_EXPIRED': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Specialists 1c: nested variant of the same expiry.
      {
        const nested = patchNestedAsk(session.toolCalls, action.requestId, (seg) => ({
          ...seg,
          status: 'failed',
          requestId: undefined,
          resolvedRequestId: undefined,
          error: 'This request closed before an answer reached it.',
        }), /* matchResolved */ true);
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }

      const toolCalls = new Map(session.toolCalls);
      for (const [id, tool] of toolCalls) {
        const heldHere = tool.status === 'awaiting-approval' && tool.requestId === action.requestId;
        // A cancelled native ask arrives Resolved THEN Expired: the card is already 'running' with the
        // note, and the expiry (nobody answered) must still reach it.
        const clearedByResolution = tool.status === 'running' && tool.resolvedRequestId === action.requestId;
        if (heldHere && action.reason === 'hook-closed') {
          // 'hook-closed': Claude Code's own menu may still be on screen. Keep the card awaiting (status
          // dot and send gates stay correct), drop the dead requestId, mark `expired`; the menu-gone
          // rule, a transcript result or Dismiss settles it.
          toolCalls.set(id, { ...tool, requestId: undefined, expired: true });
          break;
        }
        if (heldHere && action.reason === 'app-timeout') {
          // The app's own 2h hold answered with a deny.
          toolCalls.set(id, {
            ...tool,
            status: 'failed',
            requestId: undefined,
            answeredElsewhere: undefined,
            resolvedRequestId: undefined,
            error: 'No answer came in time, so YouCoded declined this request and Claude moved on.',
          });
          break;
        }
        if (heldHere || clearedByResolution) {
          // 'delivery-failed' or no reason: RESOLVE, never keep. Native has no terminal menu and the
          // socket is gone. Do not flip this default.
          toolCalls.set(id, {
            ...tool,
            status: 'failed',
            requestId: undefined,
            // Nobody answered.
            answeredElsewhere: undefined,
            resolvedRequestId: undefined,
            error: 'This request closed before an answer reached it.',
          });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_CARD_RESOLVED': {
      // Quietly settle a KEPT card only: a live ask goes through its buttons, and a failed card
      // keeps its error.
      const session = next.get(action.sessionId);
      if (!session) return state;
      const tool = session.toolCalls.get(action.toolUseId);
      if (!tool || !tool.expired || tool.status !== 'awaiting-approval') return state;
      const toolCalls = new Map(session.toolCalls);
      // 'complete', no error: a later transcript result overwrites it.
      const { expired: _resolved, ...rest } = tool;
      toolCalls.set(action.toolUseId, { ...rest, status: 'complete' });
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_RESOLVED_ELSEWHERE':
    case 'PERMISSION_REPLAY_COMPLETE': {
      // Answered while this client could not see it: back to 'running' with `answeredElsewhere`,
      // never 'failed'. The result arrives by transcript or Refresh.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // The fill's list of open asks settles every answer still unreplied.
      if (action.type === 'PERMISSION_REPLAY_COMPLETE') {
        const answered = reconcileAnswers(session.toolCalls, new Set(action.pendingRequestIds));
        if (answered) return reduce(new Map(next).set(action.sessionId, { ...session, toolCalls: answered }), action);
      }
      const single = action.type === 'PERMISSION_RESOLVED_ELSEWHERE' ? action.requestId : null;
      const silent = action.type === 'PERMISSION_RESOLVED_ELSEWHERE' && action.silent === true;
      const pending = action.type === 'PERMISSION_REPLAY_COMPLETE' ? new Set(action.pendingRequestIds) : null;
      const isResolved = (requestId: string | undefined) =>
        !!requestId && (single !== null ? requestId === single : !pending!.has(requestId));

      let toolCalls: Map<string, ToolCallState> | null = null;
      // Nested (specialist) asks first — same clearing PERMISSION_RESPONDED does.
      if (single !== null) {
        const nested = patchNestedAsk(session.toolCalls, single, (seg) => ({
          ...seg, status: 'running', requestId: undefined, resolvedRequestId: seg.requestId,
        }));
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }
      for (const [id, tool] of session.toolCalls) {
        if (tool.status !== 'awaiting-approval' || !isResolved(tool.requestId)) continue;
        toolCalls ??= new Map(session.toolCalls);
        // A budget gate gets no result: close it.
        const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
        toolCalls.set(id, {
          ...tool,
          status: isBudgetGate ? 'complete' : 'running',
          requestId: undefined,
          answeredElsewhere: isBudgetGate || silent ? undefined : true,
          resolvedRequestId: isBudgetGate ? undefined : tool.requestId,
          // Destin, watching deck W-12: kept on the card so its opened view can say which device answered.
          ...(action.type === 'PERMISSION_RESOLVED_ELSEWHERE' && action.answeredFrom && !isBudgetGate ? { answeredFrom: action.answeredFrom } : {}),
        });
      }
      // The screen that answered has already moved its card on: it still says which device's answer counted.
      if (action.type === 'PERMISSION_RESOLVED_ELSEWHERE' && action.answeredFrom) {
        for (const [id, tool] of session.toolCalls) {
          if (tool.status === 'awaiting-approval' || tool.answeredRequestId !== action.requestId) continue;
          (toolCalls ??= new Map(session.toolCalls)).set(id, { ...tool, answeredFrom: action.answeredFrom });
        }
      }
      // Nested asks too: none may keep live-looking buttons.
      if (pending) {
        for (const tool of session.toolCalls.values()) {
          for (const seg of tool.subagentSegments ?? []) {
            if (seg.type !== 'tool' || seg.status !== 'awaiting-approval' || !seg.requestId || pending.has(seg.requestId)) continue;
            const patched = patchNestedAsk(toolCalls ?? session.toolCalls, seg.requestId, (s) => ({
              ...s, status: 'running', requestId: undefined, resolvedRequestId: s.requestId,
            }));
            if (patched) toolCalls = patched;
          }
        }
      }
      if (!toolCalls) return state;                 // nothing was awaiting: same reference, no re-render
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    default:
      return undefined;
  }
}
