// What a Claude Code request could do that deserves the red card. DISPLAY only: Claude Code decides whether to ask,
// and this never answers, adds or blocks a request.
import os from 'node:os';
import type { FloorStop } from '../shared/types';
import { judgeCommand } from './harness/tools/command-judgement';
import { protectedConfigStop } from './harness/tools/protected-config-bash';
import { checkPathGuard } from './harness/tools/guards';

/** Left out: the floors that only mean "this could not be checked", which would turn ordinary Claude Code requests red. */
const SHOWN: readonly FloorStop[] = ['removal', 'removal-if-empty', 'removal-unknown', 'secret-path', 'admin', 'protected-config'];

export function askRisk(toolName: string, input: Record<string, unknown> | undefined, cwd: string | undefined): FloorStop | undefined {
  if (!input || !cwd) return undefined;
  try {
    let floor: FloorStop | undefined;
    if (toolName === 'Bash' && typeof input.command === 'string') {
      const judged = judgeCommand(input.command, { cwd, home: os.homedir() });
      floor = judged.admin ? 'admin' : judged.floor;
    } else if ((toolName === 'Edit' || toolName === 'Write' || toolName === 'Read') && typeof input.file_path === 'string' && input.file_path) {
      floor = checkPathGuard(input.file_path, cwd).kind === 'deny' ? 'secret-path' : protectedConfigStop(toolName, input.file_path, cwd, false) ?? undefined;
    }
    return floor && SHOWN.includes(floor) ? floor : undefined;
  } catch {
    return undefined; // benign: the card is drawn without the red mark
  }
}
