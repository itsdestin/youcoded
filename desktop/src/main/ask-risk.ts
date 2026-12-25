// What a Claude Code request could do that deserves the red card. DISPLAY only: Claude Code decides whether to ask,
// and this never answers, adds or blocks a request.
import os from 'node:os';
import type { FloorStop } from '../shared/types';
import { judgeCommand } from './harness/tools/command-judgement';
import { protectedConfigStop } from './harness/tools/protected-config-bash';
import { checkPathGuard } from './harness/tools/guards';

/** Left out: the floors that only mean "this could not be checked", which would turn ordinary Claude Code requests red. */
const SHOWN: readonly FloorStop[] = ['removal', 'removal-if-empty', 'removal-unknown', 'secret-path', 'admin', 'protected-config'];

// The command judge reads bash. These are PowerShell's own words, at the start of a command only.
const POWERSHELL_DELETE = /(?:^|[;|&({\n])\s*(?:remove-item|ri|rm|rmdir|rd|del|erase|clear-content|clear-recyclebin)(?=\s|$)/i;
const POWERSHELL_ADMIN = /\bstart-process\b[^;\n]*-verb\s+['"]?runas\b/i;

export function askRisk(toolName: string, input: Record<string, unknown> | undefined, cwd: string | undefined): FloorStop | undefined {
  if (!input || !cwd) return undefined;
  try {
    let floor: FloorStop | undefined;
    if (toolName === 'Bash' && typeof input.command === 'string') {
      const judged = judgeCommand(input.command, { cwd, home: os.homedir() });
      floor = judged.admin ? 'admin' : judged.floor;
    } else if (toolName === 'PowerShell' && typeof input.command === 'string') {
      floor = POWERSHELL_ADMIN.test(input.command) ? 'admin' : POWERSHELL_DELETE.test(input.command) ? 'removal' : undefined;
    } else if (/^(?:Edit|MultiEdit|NotebookEdit|Write|Read)$/.test(toolName)) {
      const file = input.file_path ?? input.notebook_path;
      if (typeof file !== 'string' || !file) return undefined;
      floor = checkPathGuard(file, cwd).kind === 'deny' ? 'secret-path' : protectedConfigStop(toolName.replace(/^(?:Multi|Notebook)/, ''), file, cwd, false) ?? undefined;
    }
    return floor && SHOWN.includes(floor) ? floor : undefined;
  } catch {
    return undefined; // benign: the card is drawn without the red mark
  }
}
