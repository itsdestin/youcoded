import { HookEvent, type FloorStop } from '../../shared/types';

const FLOOR_STOPS: FloorStop[] = ['removal', 'removal-if-empty', 'removal-unknown', 'secret-path', 'secret-maybe', 'admin', 'protected-config'];
import { ChatAction } from './chat-types';
import { flushTranscriptActions } from './transcript-batch';

/**
 * Maps a HookEvent into a ChatAction. Now only handles permission events —
 * all other chat state comes from the transcript watcher.
 */
export function hookEventToAction(event: HookEvent): ChatAction | null {
  const { type, sessionId, payload } = event;

  switch (type) {
    case 'PermissionRequest': {
      const toolName = (payload.tool_name as string) || 'Unknown';
      const toolInput = (payload.tool_input as Record<string, unknown>) || {};
      const requestId = payload._requestId as string;
      const permissionSuggestions = payload.permission_suggestions as string[] | undefined;
      // Native broker rides denyListed along the payload (permission-broker.ts) —
      // mirror permissionSuggestions' optional-passthrough so ToolCard can gate
      // the "Always allow" consequence warning. Absent for CC hook events. Task 13.
      const denyListed = payload.denyListed as boolean | undefined;
      // Same optional-passthrough for `external`: the ask was forced by a path
      // outside the session folder, which also skips the permission rules on
      // every later call — so ToolCard must NOT offer "Always allow". Absent for
      // CC hook events. See spec 2026-08-11, finding 3.
      const external = payload.external as boolean | undefined;
      // A floor's forced ask (permission-broker.ts `floorStop`): no "Always
      // allow", for the same can-never-be-honoured reason. Validated against
      // the union — a peer on another build degrades to an ordinary ask.
      const floorStop: FloorStop | undefined = FLOOR_STOPS.includes(payload.floorStop as FloorStop)
        ? payload.floorStop as FloorStop : undefined;
      // Validate against the union rather than trusting the wire — a remote
      // peer on an older/newer build must degrade to the generic row, never
      // to a mode-shaped string the safety-stop footer misreads.
      const rawMode = payload.permissionMode;
      const permissionMode =
        rawMode === 'ask' || rawMode === 'auto-edit' || rawMode === 'full-auto' ? rawMode : undefined;

      if (!requestId) return null;

      // Specialists 1c: the broker spreads `specialist` {childId, agentType,
      // title, parentToolCallId} onto a routed child ask (permission-broker.ts).
      // Validate the shape rather than trust the wire — a payload missing the
      // child id degrades to a plain (top-level) ask, never to a mis-nested one.
      const rawSpecialist = payload.specialist as Record<string, unknown> | undefined;
      const nativeSpecialist = rawSpecialist && typeof rawSpecialist.childId === 'string'
        ? {
            childId: rawSpecialist.childId,
            agentType: typeof rawSpecialist.agentType === 'string' ? rawSpecialist.agentType : 'specialist',
            title: typeof rawSpecialist.title === 'string' ? rawSpecialist.title : 'A specialist',
            parentToolCallId: typeof rawSpecialist.parentToolCallId === 'string' ? rawSpecialist.parentToolCallId : undefined,
          }
        : undefined;
      // A4 (2026-10-22): Claude Code stamps `agent_id` on a hook payload only when the hook fires
      // INSIDE a subagent (its own schema: "Present only when the hook fires from within a subagent…
      // Absent for the main thread"; verified in CLI 2.1.308 — docs/cc-dependencies.md). It is the
      // helper's task id, which is what the Agent card carries as agentId, so the ask can be pinned
      // on that helper and its row/chip can say "needs you". The reducer finds the card by that id;
      // an id it cannot find degrades to a plain top-level ask, never a guess.
      const ccAgentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
      const specialist = nativeSpecialist ?? (ccAgentId
        ? {
            childId: ccAgentId,
            agentType: typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : 'subagent',
            title: typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : 'A subagent',
            parentToolCallId: undefined,
          }
        : undefined);

      return {
        type: 'PERMISSION_REQUEST',
        sessionId,
        toolName,
        input: toolInput,
        requestId,
        permissionSuggestions: permissionSuggestions || undefined,
        denyListed: denyListed || undefined,
        external: external || undefined,
        floorStop,
        permissionMode,
        // Validated like the mode: only a literal true counts, so an older or foreign peer degrades to "not offered".
        chainsHonoured: payload.chainsHonoured === true ? true : undefined,
        specialist,
      };
    }

    // Remote access batch 2 (§7): the broker/relay's "this ask is no longer open"
    // signal. Until batch 2 it was a host-side purge only; a phone that never
    // saw the answer kept live-looking Yes/No buttons on a dead question.
    case 'PermissionResolved': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      // Destin, watching deck W-12: a closing event that names the paired device which answered. The shape is checked, never trusted (a device name is shown as text).
      const from = payload.answeredFrom as { device?: unknown; allowed?: unknown } | undefined;
      const answeredFrom = from && typeof from.device === 'string' && from.device.length > 0 && from.device.length <= 80 && typeof from.allowed === 'boolean'
        ? { device: from.device, allowed: from.allowed } : undefined;
      return { type: 'PERMISSION_RESOLVED_ELSEWHERE', sessionId, requestId, ...(answeredFrom ? { answeredFrom } : {}) };
    }

    // admin-password design §2.5: a running Bash call's sudo is waiting for
    // the computer password. Unlike PermissionRequest, the card is matched
    // by `toolUseId` DIRECTLY (the broker/askpass-server already know exactly
    // which Bash call is asking — no name/input guessing needed), and the
    // payload NEVER carries a password field or tool_input (R13/R14).
    case 'PasswordRequest': {
      const requestId = payload._requestId as string;
      const toolUseId = payload.toolUseId as string;
      const command = payload.command as string;
      if (!requestId || !toolUseId || typeof command !== 'string') return null;
      const via = typeof payload.via === 'string' ? payload.via : undefined;
      const triesLeft = typeof payload.triesLeft === 'number' ? payload.triesLeft : undefined;
      // Same validate-the-shape-not-the-wire posture as PermissionRequest's
      // own specialist field above — a peer on another build degrades to an
      // unlabelled top-level ask rather than a mis-nested one.
      const rawSpecialist = payload.specialist as Record<string, unknown> | undefined;
      const nativeSpecialist = rawSpecialist && typeof rawSpecialist.childId === 'string'
        ? {
            childId: rawSpecialist.childId,
            agentType: typeof rawSpecialist.agentType === 'string' ? rawSpecialist.agentType : 'specialist',
            title: typeof rawSpecialist.title === 'string' ? rawSpecialist.title : 'A specialist',
            parentToolCallId: typeof rawSpecialist.parentToolCallId === 'string' ? rawSpecialist.parentToolCallId : undefined,
          }
        : undefined;
      // A4 (2026-10-22): Claude Code stamps `agent_id` on a hook payload only when the hook fires
      // INSIDE a subagent (its own schema: "Present only when the hook fires from within a subagent…
      // Absent for the main thread"; verified in CLI 2.1.308 — docs/cc-dependencies.md). It is the
      // helper's task id, which is what the Agent card carries as agentId, so the ask can be pinned
      // on that helper and its row/chip can say "needs you". The reducer finds the card by that id;
      // an id it cannot find degrades to a plain top-level ask, never a guess.
      const ccAgentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
      const specialist = nativeSpecialist ?? (ccAgentId
        ? {
            childId: ccAgentId,
            agentType: typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : 'subagent',
            title: typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : 'A subagent',
            parentToolCallId: undefined,
          }
        : undefined);
      return { type: 'PASSWORD_REQUEST', sessionId, requestId, toolUseId, command, via, triesLeft, specialist };
    }

    // admin-password design §2.2/§2.6: the ask stopped being pending — a
    // delivered password, a refused/closed socket, or a session
    // Stop/Skip/close/quit. Clears the card's field; "no field" either way,
    // never a claim about whether the password itself was accepted (sudo's
    // own next askpass round, or the tool result, says that).
    case 'PasswordResolved': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      return { type: 'PASSWORD_RESOLVED', sessionId, requestId };
    }

    case 'PermissionExpired': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      // Why the ask ended (hook-relay.ts / EventBridge.kt). Unknown values are
      // dropped so the reducer's safe default (resolve the card) applies.
      const r = payload._reason;
      const reason = r === 'app-timeout' || r === 'delivery-failed' || r === 'hook-closed' ? r : undefined;
      return { type: 'PERMISSION_EXPIRED', sessionId, requestId, ...(reason ? { reason } : {}) };
    }

    default:
      return null;
  }
}

/**
 * Computes the action for a hook event and applies it — shared by App.tsx (main
 * window) and useBuddyFeed.ts (buddy window), both of which batch transcript
 * deltas into animation frames but dispatch hook events immediately. WHY the
 * flush (2026-09-28, journeys/permission-approve.json step 8 flake under
 * load): a stalled frame can leave a chronologically earlier transcript delta
 * queued while this synchronous dispatch applies first — flushing the queue
 * first (same cut-line flush RemoteSnapshotExporter/chat:hydrate use)
 * restores real order instead of racing it. `transform` lets a caller adjust
 * the action (e.g. App.tsx's desktop-only "silent" resolve) before it applies.
 */
export function applyHookEvent(
  event: HookEvent,
  dispatch: (action: ChatAction) => void,
  transform?: (action: ChatAction) => void,
): ChatAction | null {
  const action = hookEventToAction(event);
  if (action) {
    transform?.(action);
    flushTranscriptActions();
    dispatch(action);
  }
  return action;
}
