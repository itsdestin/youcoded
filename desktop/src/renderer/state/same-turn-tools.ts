import type { ToolCallState, ToolGroupState } from '../../shared/types';

/**
 * Are these tool groups and their calls the same objects in both versions of the maps? `toolGroups` / `toolCalls`
 * are chat-wide and new on any tool event, so a memo must look only at the entries it draws.
 */
export function sameToolEntries(
  groupIds: readonly string[],
  prevGroups: Map<string, ToolGroupState>,
  prevCalls: Map<string, ToolCallState>,
  nextGroups: Map<string, ToolGroupState>,
  nextCalls: Map<string, ToolCallState>,
): boolean {
  for (const gid of groupIds) {
    const group = nextGroups.get(gid);
    if (prevGroups.get(gid) !== group) return false;
    for (const id of group?.toolIds ?? []) if (prevCalls.get(id) !== nextCalls.get(id)) return false;
  }
  return true;
}
