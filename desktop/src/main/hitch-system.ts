// How busy the WHOLE computer was, for the hitch recorder (hitch-recorder.ts).
//
// WHY (2026-12-21, owner's freeze log): the longest engine stalls showed the app's own code mostly IDLE in their CPU
// profiles, and the system log showed eight test-run Chrome windows using several cores and 1+ GB each at that moment.
// Without a whole-computer reading the recorder cannot tell "the app was stuck" from "the computer was busy". This
// module reads a few numbers the operating system already keeps, never anything about other programs by name.
//
// Recorded (numbers only): load average over 1 minute and core count (not Windows: it has no load average), memory
// available and swap in use (MB), and on Linux the kernel's pressure figures (share of the last 10 s that work was
// waiting for the processor, memory or disk). Read asynchronously, at most every few seconds (performance rule 1:
// the main process never blocks). Never recorded: process names, command lines, user names, paths.
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';

export interface SysSample {
  /** 1-minute load average, rounded to 0.1; null on Windows (always 0 there, which would read as "idle"). */
  load: number | null;
  cores: number;
  /** Memory available to start new work without swapping, MB. */
  memFreeMB: number;
  /** Swap in use, MB (Linux only; null elsewhere). */
  swapMB: number | null;
  /** Linux pressure, % of the last 10 s some task waited: cpu, mem(ory), io (disk). Absent where the kernel has none. */
  psi?: { cpu: number; mem: number; io: number };
}

type ReadFile = (p: string, enc: 'utf8') => Promise<string>;

/** "some avg10=12.34 ..." -> 12.3 (the first line of a /proc/pressure file). */
export function parsePressure(text: string): number | null {
  const m = /^some avg10=([\d.]+)/m.exec(text);
  return m ? Math.round(Number(m[1]) * 10) / 10 : null;
}

/** MemAvailable and swap in use from /proc/meminfo, in MB. */
export function parseMeminfo(text: string): { availMB: number | null; swapMB: number | null } {
  const kb = (key: string) => { const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text); return m ? Number(m[1]) : null; };
  const avail = kb('MemAvailable'); const st = kb('SwapTotal'); const sf = kb('SwapFree');
  return { availMB: avail == null ? null : Math.round(avail / 1024), swapMB: st == null || sf == null ? null : Math.round((st - sf) / 1024) };
}

export async function readSystem(platform: NodeJS.Platform = process.platform, readFile: ReadFile = fsp.readFile as ReadFile): Promise<SysSample | null> {
  try {
    const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const sample: SysSample = {
      load: platform === 'win32' ? null : Math.round(os.loadavg()[0] * 10) / 10,
      cores,
      memFreeMB: Math.round(os.freemem() / 1048576),
      swapMB: null,
    };
    if (platform === 'linux') {
      const [mi, cpu, mem, io] = await Promise.all(['/proc/meminfo', '/proc/pressure/cpu', '/proc/pressure/memory', '/proc/pressure/io']
        .map((p) => readFile(p, 'utf8').catch(() => '')));
      const m = parseMeminfo(mi);
      if (m.availMB != null) sample.memFreeMB = m.availMB; // freemem() on Linux excludes reclaimable cache; MemAvailable is the honest figure
      sample.swapMB = m.swapMB;
      const c = parsePressure(cpu), me = parsePressure(mem), i = parsePressure(io);
      if (c != null && me != null && i != null) sample.psi = { cpu: c, mem: me, io: i };
    }
    return sample;
  } catch { return null; }
}
