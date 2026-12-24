// What a Yes to a command runs, on the ask card before it is opened.
import type { ToolCallState } from '../../../shared/types';
import { removesFilesNote } from '../permissions/deny-list-copy';
import { Whole, isAgyAsk } from '../tool-views/AgyAskDetails';

/** WHY: the card's header shows the model's own description ("Remove an old list"), which is not what runs.
 *  Antigravity asks draw their own (AgyAskDetails). `opened`: the card's body already shows the command. */
export function CommandAsk({ tool, opened }: { tool: ToolCallState; opened: boolean }) {
  const { command } = tool.input;
  // The password card names the command itself.
  if (tool.status !== 'awaiting-approval' || !(tool.requestId || tool.expired) || tool.passwordAsk || isAgyAsk(tool)) return null;
  if (!(tool.toolName === 'Bash' || tool.toolName.endsWith('PowerShell')) || typeof command !== 'string' || !command) return null;
  // Full auto's safety stop already says it in its own footer.
  const note = tool.checkNote || (tool.permissionMode === 'full-auto' && tool.denyListed) ? null : removesFilesNote(command);
  if (opened && !note) return null;
  return (
    <div className="px-3 pb-2 space-y-1" data-testid="command-ask">
      {!opened && <Whole text={command} what="command" />}
      {note && <p className="text-xs text-fg">{note}</p>}
    </div>
  );
}
