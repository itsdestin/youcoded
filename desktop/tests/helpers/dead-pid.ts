// A process id nothing is running as. A literal like 999999 is a REAL process on
// Linux some of the time (pids go up to 4,194,304).
export function deadPid(): number {
  for (let pid = 4_194_000; pid > 3_000_000; pid -= 7) {
    try { process.kill(pid, 0); } catch (e: any) { if (e?.code === 'ESRCH') return pid; }
  }
  return 2_999_999;
}
