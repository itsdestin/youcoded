// Everything the app checks in one Bash command before its rules are asked, within one shared limit on the work (shared/work-limit.ts).
//
// WHY in one place: four checks, the always-asks list and the "Always allow" choices each read the whole command. Each could be slow on a
// command the others read at once, and together they could hold the app for seconds before a card was drawn.
import type { FloorStop } from '../../../shared/types';
import { bashGrantOptions } from '../../../shared/bash-grant-shapes';
import { WORK_LIMIT, withinLimit, type Allowance } from '../../../shared/work-limit';
import { adminCommandVerdict, type AdminVerdict } from './admin-command';
import { destructiveRmVerdict } from './rm-target';
import { secretPathVerdict } from './bash-secret-paths';
import { protectedConfigStop } from './protected-config-bash';

interface Judgement {
  admin: AdminVerdict | null;
  /** The first check below every rule that stops this command, apart from the admin one. Ask for it AFTER the rules have run: if they used up
   *  the work, the answer becomes "can't be confirmed". */
  readonly floor: FloorStop | undefined;
  /** Hand this to the rules that judge the same command next: they use what is left. */
  work: Allowance;
}

export function judgeCommand(command: string, ctx: { cwd: string; shellCwd?: string; home: string }): Judgement {
  const work: Allowance = { used: 0 };
  let admin: AdminVerdict | null = null;
  const stopped = withinLimit<FloorStop | undefined>(() => {
    admin = adminCommandVerdict(command);
    const stop = destructiveRmVerdict(command, ctx)?.kind ?? secretPathVerdict(command, ctx)?.kind ?? protectedConfigStop('Bash', command, ctx.cwd, true, ctx.shellCwd);
    // WHY built here although only the card shows them: a command whose choices cannot be worked out must get the warning as well. The
    // builder asks the always-asks list about it on the way.
    if (stop === undefined) bashGrantOptions(command);
    return stop;
  }, () => {
    // Not read to the end: "can't be confirmed", and no shortcut for an admin command either. A refused program stays refused.
    if (admin?.kind !== 'refuse') admin = null;
    return 'protected-config-check';
  }, work);
  return { admin, work, get floor() { return stopped ?? (work.used >= WORK_LIMIT ? 'protected-config-check' : undefined); } };
}
