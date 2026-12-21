// Kill a child and everything it started. Shared by the chat process (acp-client.ts) and the skills sync's agy commands.
import { spawn, type ChildProcess } from 'node:child_process';

/**
 * POSIX: the child must have been spawned `detached` (its own process group), so -pid reaches its tools and never our own group.
 * Windows: taskkill /T (with shell:true a plain kill() reaches only the shell). Never throws.
 */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => { try { child.kill(); } catch { /* benign: already gone */ } });
    } catch { try { child.kill(); } catch { /* benign: already gone */ } }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* benign: already gone */ } }
}
