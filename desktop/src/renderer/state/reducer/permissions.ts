import { ChatAction, ChatState } from '../chat-types';
import { SubagentSegment, ToolCallState, type PasswordAsk } from '../../../shared/types';
import { answerStep, reannounced, reconcileAnswers } from '../permission-answer';
import { nextGroupId, stableStringify, getOrCreateTurn, findSpecialistCard } from './shared';

// Reducer cases for asks on tool cards: permission, admin password, and how each is settled.

/** Specialists 1c: patch one tool segment (by requestId) inside every Task
 *  card. Returns null when no nested segment holds that requestId. */
function patchNestedAsk(
  toolCalls: Map<string, ToolCallState>,
  requestId: string,
  patch: (seg: Extract<SubagentSegment, { type: 'tool' }>) => Extract<SubagentSegment, { type: 'tool' }>,
  // Also match a running row a resolution already cleared of this id (batch 2: an expiry
  // that follows the resolution must still reach it).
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

      // Specialists 1c: an ask a specialist CHILD raised nests under the Task
      // card that hired it — never a top-level card, and never bound to one of
      // the PARENT's own running tools by name (a background child's Bash ask
      // arriving while the parent runs its own Bash would otherwise hijack
      // the parent's card: a consent bug). Same two-tier match as below, but
      // over the card's segments; unmatched → a synthetic `sa-perm-` segment
      // the child's real tool-use event reclaims (applySubagentEvent).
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
        // No card to nest under (a routed ask replayed onto a timeline without
        // its Task card) — fall through to the top-level path rather than lose
        // an answerable ask. It still says who asked, via ToolCard's specialist
        // label (the action's specialist field is preserved on the card).
      }

      // Find the matching running tool. Match order, most → least specific:
      //   1. same name AND identical input — disambiguates parallel same-name
      //      tools (e.g. two Bash calls in one batch). Without it the approval
      //      card rendered tool A's input while its buttons approved tool B's
      //      command.
      //   2. first running tool with the same name (hook payload and
      //      transcript input shapes can differ — degrade safely)
      // There is deliberately NO name-agnostic third tier. Until 2026-08-09 an
      // `anyRunningId` fallback bound the ask to the first running tool of ANY
      // name, so an ask that arrived before its own tool_use event hijacked an
      // unrelated card: the card kept saying "Bash" while its buttons approved
      // Read (Destin, M1–M3 dogfood). That fallback was the ORIGINAL naive
      // implementation — its own comment called it "the arbitrary
      // first-running-tool fallback" — and tiers 1 and 2 were added in front of
      // it without ever removing it, so it was vestigial, not load-bearing.
      // Showing one tool's identity on a card that authorizes another is a
      // CONSENT bug: the honest fallback is the synthetic card below, which
      // describes the ask's own payload and is reclaimed by TRANSCRIPT_TOOL_USE
      // when the real event lands.
      // (An older requestId pass was unreachable — a running tool never carried
      // a requestId; PERMISSION_RESPONDED clears it. That is no longer quite
      // true: a card whose ask was overwritten keeps the requestId while
      // reverting to 'running', which is exactly the stale binding the loop
      // directly below detects and clears.)
      // WHY this pre-scan (perf, 2026-09-23): nearly every heartbeat (below) is the
      // "already awaiting" no-op, so decide it BEFORE copying the whole toolCalls
      // Map. Same outcome as the loop's early return, whose clears were discarded.
      for (const tool of session.toolCalls.values()) {
        if (tool.requestId === action.requestId && tool.status === 'awaiting-approval') return state;
      }
      // One-core R6-2: this screen has answered this ask and drawn it as answered. A beat sent before the answer landed must not bring the
      // card back; one that arrives after the answer's reply was lost means the computer still has the ask open (the card goes back).
      const again = reannounced(session.toolCalls, action.requestId);
      if (again === 'ignore') return state;
      if (again) { next.set(action.sessionId, { ...session, toolCalls: again }); return next; }
      const toolCalls = new Map(session.toolCalls);

      // This action is REPEATABLE (2026-08-16): main re-announces every
      // still-pending ask on a heartbeat, so a card that never rendered — or
      // that a later event overwrote — heals itself instead of hanging the turn
      // forever on an ask nobody can answer. Two consequences, both handled
      // here BEFORE the match loop, because the loop only ever looks at
      // 'running' tools and cannot see either case:
      //   • Already bound and awaiting → nothing to do. Return `state` itself
      //     (not a rebuilt Map): a fresh object every few seconds would
      //     re-render the timeline for no change.
      //   • Held by a card in any OTHER status → that binding is stale, and
      //     tier 2 (name-only) would otherwise hand this same requestId to a
      //     SECOND running card, putting Allow/Deny on two cards for one ask.
      //     Drop the dead requestId so the match below can re-bind cleanly.
      for (const [id, tool] of toolCalls) {
        if (tool.requestId !== action.requestId) continue;
        if (tool.status === 'awaiting-approval') return state;
        toolCalls.set(id, { ...tool, requestId: undefined });
      }

      let inputMatchId: string | null = null;
      let nameMatchId: string | null = null;
      const wantedInput = action.input ? stableStringify(action.input) : null;
      for (const [id, tool] of toolCalls) {
        // A helper's ask with no Task card to nest under must never bind to one
        // of the PARENT's running tools by name (the consent bug the specialist
        // branch above exists to prevent) — it gets the synthetic card below.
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
          // A new ask on this card: the previous one's "answered elsewhere" note is
          // about a different question (T2 review, 10).
          answeredElsewhere: undefined,
          resolvedRequestId: undefined,
          // Fix: the card must show the input THIS request is about. Tier 2
          // binds to a card matched only by NAME, so its input belongs to an
          // earlier call — that is how the second AskUserQuestion of a session
          // re-displayed the first one's question and options while the
          // terminal showed the correct one. For AskUserQuestion this is a
          // correctness bug, not just a cosmetic one: AskUserQuestionCard
          // echoes tool.input.questions back in updatedInput.
          // Both surviving tiers match on tool NAME, so this only ever refreshes
          // the input of a card that already names the right tool. (This clause
          // used to carry a carve-out for a name-agnostic third tier; that tier
          // was deleted 2026-08-09 — see the match-order comment above.)
          // hook-dispatcher defaults a missing tool_input to `{}`, so require a
          // non-empty payload or we would blank out a good card.
          ...(targetId === nameMatchId && inputMatchId === null
              && action.input && Object.keys(action.input).length > 0
                ? { input: action.input } : {}),
          permissionSuggestions: action.permissionSuggestions,
          denyListed: action.denyListed,
          external: action.external,
          floorStop: action.floorStop,
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
          ...(action.specialist ? { specialist: action.specialist } : {}),
        });
        found = true;
      }

      if (!found) {
        // (The "never synthesize a SECOND placeholder for a requestId we
        // already hold" guard that used to live here moved ABOVE the match
        // loop in the 2026-08-16 heartbeat change — it has to run before tier 2
        // can bind a second card, not only when tier 2 misses. By this line
        // nothing holds action.requestId: it was either returned early as an
        // intact ask, or cleared as a stale binding.)

        // Permission hook arrived before transcript watcher — create synthetic tool entry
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
          permissionMode: action.permissionMode,
          chainsHonoured: action.chainsHonoured,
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

    // admin-password design §2.5/§2.6: a running Bash call's sudo is waiting
    // for the password. Unlike PERMISSION_REQUEST, `toolUseId` names the
    // exact card directly — no name/input matching, because the broker/
    // askpass-server already know exactly which call is asking.
    case 'PASSWORD_REQUEST': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const ask: PasswordAsk = {
        requestId: action.requestId,
        command: action.command,
        ...(action.via ? { via: action.via } : {}),
        ...(typeof action.triesLeft === 'number' ? { triesLeft: action.triesLeft } : {}),
      };

      // Specialists 1c: a child's OWN sudo nests under the Task card that
      // hired it, exactly like a routed permission ask (findSpecialistCard,
      // used by PERMISSION_REQUEST above) — the card's toolUseId lives inside
      // that Task card's subagentSegments, never in session.toolCalls.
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
            // Repeatable like PERMISSION_REQUEST's own heartbeat — an
            // unchanged requestId is a no-op so a 3s re-announce doesn't
            // rebuild the whole Map for nothing.
            if (seg.passwordAsk?.requestId === action.requestId) return state;
            // Bug (Destin, real-machine test): the command looked like it was
            // still running while the password card waited — nothing marked
            // it as needing input. Flips this row to 'awaiting-approval' the
            // same way a nested permission ask does (PERMISSION_REQUEST
            // above) — every existing 'awaiting-approval' consumer that also
            // needs to recognize a password ask now goes through
            // needsUserAnswer() (specialist-cards.ts) instead of a bare
            // requestId check.
            const nextSegs = [...segs!];
            nextSegs[idx] = { ...seg, passwordAsk: ask, status: 'awaiting-approval' };
            const toolCalls = new Map(session.toolCalls);
            toolCalls.set(cardId, { ...card, subagentSegments: nextSegs });
            next.set(action.sessionId, { ...session, toolCalls });
            return next;
          }
        }
        // No segment to nest under yet (a routed ask replayed onto a
        // timeline without its Task card, or the child's own tool-use event
        // hasn't landed) — fall through to the top-level path below, which
        // still carries the specialist label via ToolCallState.specialist.
      }

      const existing = session.toolCalls.get(action.toolUseId);
      if (existing?.passwordAsk?.requestId === action.requestId) return state; // heartbeat no-op
      const toolCalls = new Map(session.toolCalls);
      if (existing) {
        toolCalls.set(action.toolUseId, {
          ...existing,
          passwordAsk: ask,
          // Same flip as the nested branch above — a top-level password ask
          // must look and act exactly like a pending permission ask.
          status: 'awaiting-approval',
          ...(action.specialist
            ? { specialist: { childId: action.specialist.childId, agentType: action.specialist.agentType, title: action.specialist.title } }
            : {}),
        });
      } else {
        // A password ask necessarily happens strictly AFTER its Bash call's
        // own tool-use event (sudo cannot run before the shell exists), so
        // this is a genuine race/replay edge rather than the ordinary case
        // PERMISSION_REQUEST's synthetic-card fallback exists for — but drop
        // it rather than fabricate a card with an empty toolName/input that
        // the real tool-use event would then have to reconcile with.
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
        // Back to 'running' — the mirror of PASSWORD_REQUEST's flip. If the
        // command already finished by the time this lands (a genuine result
        // beat the resolution — see TRANSCRIPT_TOOL_RESULT's own passwordAsk
        // drop), `rest.status` is already 'complete'/'failed' and this would
        // wrongly revive it, so only flip a row this action's OWN ask is
        // still holding open.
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
      // Deliberately NO clearing of an "answered elsewhere" note here (T2 re-review, 2):
      // every answering device BROADCASTS this action, and on a watching device it lands
      // after the host's resolution — the note is true there. The answering device never
      // gets the note in the first place: a native ask's resolution is hidden by the shim
      // while the answer is in flight, and a Claude Code ask replies first.
      for (const [id, tool] of toolCalls) {
        if (tool.status === 'awaiting-approval' && tool.requestId === action.requestId) {
          // Fix: native budget gates (max_steps / doom_loop) are synthetic asks
          // with NO real tool execution behind them — no TRANSCRIPT_TOOL_RESULT
          // ever arrives to close the card. Leaving it 'running' orphans it, and
          // endTurn() then force-fails it 'Turn ended' on a normal finish.
          // (This used to also cite PERMISSION_REQUEST's tier-3 "first running
          // tool of any name" fallback reusing the stale card. That tier was
          // deleted 2026-08-09 — see the match-order comment in
          // PERMISSION_REQUEST. The carve-out below is still needed for the
          // endTurn reason alone.)
          // Close it 'complete' on any response instead (PERMISSION_RESPONDED
          // can't tell Yes from No — it carries only the requestId). Keyed on
          // toolName, not the perm- id prefix, which would wrongly close real
          // tools whose hook merely beat the transcript.
          const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
          toolCalls.set(id, { ...tool, status: isBudgetGate ? 'complete' : 'running', requestId: undefined });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    // One-core R6-2: a phone's instant permission answer (state/permission-answer.ts).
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
          error: 'This request closed before an answer reached it.', // was transport jargon that also claimed no answer was sent — tests/permission-expired-wording.test.ts
        }), /* matchResolved */ true);
        if (nested) { next.set(action.sessionId, { ...session, toolCalls: nested }); return next; }
      }

      const toolCalls = new Map(session.toolCalls);
      for (const [id, tool] of toolCalls) {
        const heldHere = tool.status === 'awaiting-approval' && tool.requestId === action.requestId;
        // T2 review (2): a cancelled native ask arrives as Resolved THEN Expired, and the
        // resolution has already moved the card to running with the "answered" note. The
        // expiry is the truth — nobody answered — so it must still reach that card.
        // Matched by the kept id alone: a desktop window clears a resolution silently (no
        // note), and the expiry must reach that card too.
        const clearedByResolution = tool.status === 'running' && tool.resolvedRequestId === action.requestId;
        if (heldHere && action.reason === 'hook-closed') {
          // The hook's far end went away first (the relay's backstop, Claude Code
          // killing the hook) — but Claude Code's OWN menu may still be on screen
          // waiting. KEEP the card: it stays awaiting-approval so the session dot
          // stays "needs you" and the send gates keep refusing to type into that
          // menu. It loses its dead requestId and gains `expired`; the prompt
          // detector's menu-gone rule, the transcript result or Dismiss settles
          // it. (2026-07-30 permission-ask-timeout spec §2/§2a — the reported
          // bug was this card flipping to 'failed', so the session looked idle
          // while Claude Code was still blocked.) The reducer never reads the
          // terminal itself.
          toolCalls.set(id, { ...tool, requestId: undefined, expired: true });
          break;
        }
        if (heldHere && action.reason === 'app-timeout') {
          // The app's own 2h hold answered with a deny — say exactly that.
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
          // 'delivery-failed' or NO reason (the native broker's cancel, an older
          // remote client): RESOLVE, never keep — native sessions have no
          // terminal menu to fall back on, and a failed delivery means the
          // socket is provably gone. Do not flip this default (spec §2c/§2d).
          toolCalls.set(id, {
            ...tool,
            status: 'failed',
            requestId: undefined,
            // The note and the kept id go with the truth: nobody answered (T2 review).
            answeredElsewhere: undefined,
            resolvedRequestId: undefined,
            error: 'This request closed before an answer reached it.', // was transport jargon that also claimed no answer was sent — tests/permission-expired-wording.test.ts
          });
          break;
        }
      }

      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_CARD_RESOLVED': {
      // Quiet local settle of a KEPT card: its menu left the terminal (answered
      // there, or through the plan card's keys) or the user clicked Dismiss.
      // Only a still-awaiting kept card settles this way — a live ask goes
      // through its buttons, and a card endTurn already failed must keep its
      // real error.
      const session = next.get(action.sessionId);
      if (!session) return state;
      const tool = session.toolCalls.get(action.toolUseId);
      if (!tool || !tool.expired || tool.status !== 'awaiting-approval') return state;
      const toolCalls = new Map(session.toolCalls);
      // 'complete' with no error: nothing failed. If the tool really runs, the
      // transcript's result overwrites this with the true outcome.
      const { expired: _resolved, ...rest } = tool;
      toolCalls.set(action.toolUseId, { ...rest, status: 'complete' });
      next.set(action.sessionId, { ...session, toolCalls });
      return next;
    }

    case 'PERMISSION_RESOLVED_ELSEWHERE':
    case 'PERMISSION_REPLAY_COMPLETE': {
      // Remote access batch 2 (§7, "consent does not lie"): an ask the computer
      // (or another phone) answered while this client could not see it. The
      // card goes back to 'running' with `answeredElsewhere` — the same shape an
      // overwritten ask takes (see PERMISSION_REQUEST's stale-binding loop) —
      // never 'failed', never a message about a socket: nothing failed, and no
      // socket closed. The result arrives through the transcript or a Refresh.
      const session = next.get(action.sessionId);
      if (!session) return state;
      // One-core R6-2: the fill's list of asks still open is the computer's own word on every answer this screen drew and has no reply for.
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
        // A budget gate has no tool behind it and no result coming — close it, as
        // PERMISSION_RESPONDED does, so endTurn cannot fail it later.
        const isBudgetGate = tool.toolName === 'max_steps' || tool.toolName === 'doom_loop';
        toolCalls.set(id, {
          ...tool,
          status: isBudgetGate ? 'complete' : 'running',
          requestId: undefined,
          answeredElsewhere: isBudgetGate || silent ? undefined : true,
          resolvedRequestId: isBudgetGate ? undefined : tool.requestId,
        });
      }
      // Replay-complete covers nested specialist asks too (T2 review, 8): a nested ask
      // answered while the phone was away must not keep live-looking buttons.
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
