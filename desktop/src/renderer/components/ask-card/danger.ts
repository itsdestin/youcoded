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
  /** Full auto's automatic check asked, and why. */
  checkNote?: string;
}

/** Whether a request gets the red card, and what the card says about it. `title` is set only where Full auto stopped:
 *  the person did not expect to be asked, so the stop names itself. */
export function dangerOf({ toolName, command, denyListed, floorStop, risk, external, permissionMode, checkNote }: DangerFacts): { title?: string; note: string } | null {
  if (checkNote) return { title: 'Stopped to check with you', note: checkNote };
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
  return denyListed ? { note: 'This can delete files or change published code.' } : null;
}
