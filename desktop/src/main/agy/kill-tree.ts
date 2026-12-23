// Kill a child and everything it started. Shared by the chat process (acp-client.ts) and the skills sync's agy commands.
import { spawn, type ChildProcess } from 'node:child_process';

/** POSIX: the child must be spawned `detached`, so -pid never hits our group. Windows: taskkill /T (shell:true). Never throws. */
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
