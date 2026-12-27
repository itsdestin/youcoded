import { HookEvent, type FloorStop } from '../../shared/types';

const FLOOR_STOPS: FloorStop[] = ['removal', 'removal-if-empty', 'removal-unknown', 'secret-path', 'secret-maybe', 'admin', 'protected-config', 'protected-config-check', 'runs-unread'];
import { ChatAction } from './chat-types';
import { flushTranscriptActions } from './transcript-batch';

/** Maps a HookEvent to a ChatAction: permission and password events only; the rest comes from the transcript. */
export function hookEventToAction(event: HookEvent): ChatAction | null {
  const { type, sessionId, payload } = event;

  switch (type) {
    case 'PermissionRequest': {
      const toolName = (payload.tool_name as string) || 'Unknown';
      const toolInput = (payload.tool_input as Record<string, unknown>) || {};
      const requestId = payload._requestId as string;
      const permissionSuggestions = payload.permission_suggestions as string[] | undefined;
      // Native broker only: gates the "Always allow" warning.
      const denyListed = payload.denyListed as boolean | undefined;
      // Asked because the path is outside the session folder: rules are skipped there, so no "Always allow".
      const external = payload.external as boolean | undefined;
      // A removal-floor ask can never be honoured by a rule either. Unknown values from another build are dropped.
      const known = (v: unknown) => (FLOOR_STOPS.includes(v as FloorStop) ? v as FloorStop : undefined);
      const floorStop = known(payload.floorStop);
      // Validated: an unknown mode from another build shows the generic row.
      const rawMode = payload.permissionMode;
      const permissionMode =
        rawMode === 'ask' || rawMode === 'auto-edit' || rawMode === 'plan' || rawMode === 'full-auto' ? rawMode : undefined;

      if (!requestId) return null;

      // A specialist child's ask. Without a child id it stays top-level rather than mis-nested.
      const rawSpecialist = payload.specialist as Record<string, unknown> | undefined;
      const nativeSpecialist = rawSpecialist && typeof rawSpecialist.childId === 'string'
        ? {
            childId: rawSpecialist.childId,
            agentType: typeof rawSpecialist.agentType === 'string' ? rawSpecialist.agentType : 'specialist',
            title: typeof rawSpecialist.title === 'string' ? rawSpecialist.title : 'A specialist',
            parentToolCallId: typeof rawSpecialist.parentToolCallId === 'string' ? rawSpecialist.parentToolCallId : undefined,
          }
        : undefined;
      // Claude Code stamps `agent_id` only on hooks fired inside a subagent (docs/cc-dependencies.md):
      // it pins the ask on that Agent card. An unknown id stays a top-level ask.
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
        risk: known(payload.risk),
        checkNote: typeof payload.checkNote === 'string' && payload.checkNote ? payload.checkNote : undefined,
        permissionMode,
        // Only a literal true counts.
        chainsHonoured: typeof payload.chainsHonoured === 'boolean' ? payload.chainsHonoured : undefined,
        automaticModels: payload.automaticModels && typeof payload.automaticModels === 'object'
          ? payload.automaticModels as { budget?: string; frontier?: string } : undefined,
        blockedTools: Array.isArray(payload.blockedTools) ? payload.blockedTools.filter((t): t is string => typeof t === 'string') : undefined,
        specialist,
      };
    }

    // The ask closed: a phone that never saw the answer must drop its Yes/No buttons.
    case 'PermissionResolved': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      // Destin, watching deck W-12: a closing event that names the paired device which answered. The shape is checked, never trusted (a device name is shown as text).
      const from = payload.answeredFrom as { device?: unknown; allowed?: unknown } | undefined;
      const answeredFrom = from && typeof from.device === 'string' && from.device.length > 0 && from.device.length <= 80 && typeof from.allowed === 'boolean'
        ? { device: from.device, allowed: from.allowed } : undefined;
      return { type: 'PERMISSION_RESOLVED_ELSEWHERE', sessionId, requestId, ...(answeredFrom ? { answeredFrom } : {}) };
    }

    // Matched to its Bash card by toolUseId directly. The payload never carries a password or tool_input.
    case 'PasswordRequest': {
      const requestId = payload._requestId as string;
      const toolUseId = payload.toolUseId as string;
      const command = payload.command as string;
      if (!requestId || !toolUseId || typeof command !== 'string') return null;
      const via = typeof payload.via === 'string' ? payload.via : undefined;
      const triesLeft = typeof payload.triesLeft === 'number' ? payload.triesLeft : undefined;
      // Validated like PermissionRequest's specialist above.
      const rawSpecialist = payload.specialist as Record<string, unknown> | undefined;
      const nativeSpecialist = rawSpecialist && typeof rawSpecialist.childId === 'string'
        ? {
            childId: rawSpecialist.childId,
            agentType: typeof rawSpecialist.agentType === 'string' ? rawSpecialist.agentType : 'specialist',
            title: typeof rawSpecialist.title === 'string' ? rawSpecialist.title : 'A specialist',
            parentToolCallId: typeof rawSpecialist.parentToolCallId === 'string' ? rawSpecialist.parentToolCallId : undefined,
          }
        : undefined;
      // As above: agent_id pins the ask on its subagent's card.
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

    // Delivered, refused or torn down: clear the field, claiming nothing about the password itself.
    case 'PasswordResolved': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      return { type: 'PASSWORD_RESOLVED', sessionId, requestId };
    }

    case 'PermissionExpired': {
      const requestId = payload._requestId as string;
      if (!requestId) return null;
      // Unknown reasons are dropped, so the reducer resolves the card.
      const r = payload._reason;
      const reason = r === 'app-timeout' || r === 'delivery-failed' || r === 'hook-closed' ? r : undefined;
      return { type: 'PERMISSION_EXPIRED', sessionId, requestId, ...(reason ? { reason } : {}) };
    }

    default:
      return null;
  }
}

/**
 * Applies a hook event's action; shared by App and the buddy, which batch transcript deltas per
 * frame but apply hook events at once. Flushes first, or a stalled frame's earlier delta would
 * apply after this.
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
