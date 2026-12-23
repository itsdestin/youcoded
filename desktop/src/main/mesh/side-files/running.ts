// Is a Claude Code this app did not start (a terminal) working in this chat right now? Claude Code writes one small file per running process, `<claude>/sessions/<pid>.json`
// (docs/cc-dependencies.md). A process that is gone leaves its file behind, so the process is asked too.
import * as path from 'node:path';
import { readCcSessionFiles } from '../../peer-sessions';

export async function claudeRunsOutside(claudeDir: string, ids: string[]): Promise<boolean> {
  for (const f of await readCcSessionFiles(path.join(claudeDir, 'sessions'))) {
    if (!f.pid || !f.sessionId || !ids.includes(f.sessionId)) continue;
    try { process.kill(f.pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return true; /* benign: no such process: a file left by one that ended */ }
  }
  return false;
}
