import type { FloorStop } from '../../../shared/types';
import { isFileEditTool } from '../../../shared/edit-grants';
import { dangerClause, floorAskNote, floorClause, fullAutoStopCopy } from '../permissions/deny-list-copy';

export interface DangerFacts {
  toolName?: string;
  command?: string;
  denyListed?: boolean;
  floorStop?: FloorStop;
  risk?: FloorStop;
  external?: boolean;
  permissionMode?: string;
}

/** Whether a request gets the red card, and what the card says about it. `title` is set only where Full auto stopped:
 *  the person did not expect to be asked, so the stop names itself. */
export function dangerOf({ toolName, command, denyListed, floorStop, risk, external, permissionMode }: DangerFacts): { title?: string; note: string } | null {
  const fullAuto = permissionMode === 'full-auto';
  if (fullAuto && external && isFileEditTool(toolName)) {
    return {
      title: `Stopped before ${toolName === 'Edit' ? 'editing' : 'writing'} outside this project`,
      note: "Full auto still stops here. This file is outside the session's working folder.",
    };
  }
  if (fullAuto && (denyListed || floorStop)) {
    const { header, subline } = fullAutoStopCopy(command, floorStop);
    return { title: header, note: subline };
  }
  if (floorStop) return { note: `${floorAskNote(floorStop)}.` };
  const clause = (command ? dangerClause(command) : null) ?? (risk ? floorClause(risk) : null);
  if (clause) return { note: clause };
  return denyListed ? { note: 'This is on the list of commands that always ask.' } : null;
}
