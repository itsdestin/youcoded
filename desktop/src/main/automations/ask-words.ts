// What the person is asked when an automation's run stops for permission, in words (the screen's amber notice
// shows these two lines). One copy, so a run on either engine asks the same way.
import { PAGES_MCP_SERVER_ID } from '../claude-code-pages-mcp';
import { PAGE_CHANGE_TOOL, PAGE_READ_TOOL } from './run-pages';

export function wordAsk(tool: string, input: Record<string, unknown>): { action: string; detail?: string } {
  const str = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  // The two page tools (plain ifs: their names are built from the page program's id).
  if (tool === `mcp__${PAGES_MCP_SERVER_ID}__${PAGE_READ_TOOL}`) return { action: 'Read a page’s information', detail: str('page') };
  if (tool === `mcp__${PAGES_MCP_SERVER_ID}__${PAGE_CHANGE_TOOL}`) return { action: 'Change a page’s information', detail: str('page') };
  switch (tool) {
    case 'Bash': return { action: 'Run a command', detail: str('command') };
    case 'Write': return { action: 'Write a file', detail: str('file_path') };
    case 'Edit': return { action: 'Change a file', detail: str('file_path') };
    case 'Read': return { action: 'Read a file', detail: str('file_path') };
    case 'Glob': case 'Grep': return { action: 'Look through a folder', detail: str('path') };
    case 'WebFetch': return { action: 'Visit a website', detail: str('url') };
    // The app's own loop asks these two when it is about to stop itself (too many steps, repeating itself).
    case 'max_steps': return { action: 'Keep going past its usual number of steps' };
    case 'doom_loop': return { action: 'Keep going though it is repeating itself' };
    default: return { action: `Use ${tool}` };
  }
}
