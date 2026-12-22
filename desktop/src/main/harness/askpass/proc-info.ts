// Reads the process facts verify.ts needs, behind an injectable ProcReader so tests
// can use fakes. Every read is async: a socket connection reaches this.
'use strict';

import { promises as fs } from 'fs';

export interface ProcStat {
  uid: number;
  mode: number;
  isFile: boolean;
  isDirectory: boolean;
}

/**
 * A pinned process instance: the kernel cannot recycle the pid while it is open.
 * Callers MUST close() every handle in a `finally`.
 */
export interface PidHandle {
  close(): void;
}

export interface ProcReader {
  /** Real path of the executable. Null if unreadable or gone; never throws. */
  exePath(pid: number): Promise<string | null>;
  /** argv, NUL-split (`ps` text is ambiguous). Null if unreadable. */
  cmdline(pid: number): Promise<string[] | null>;
  /** NUL-split environment. Null if unreadable. */
  environ(pid: number): Promise<Map<string, string> | null>;
  /** Parent pid, or null. */
  ppid(pid: number): Promise<number | null>;
  /** Start time of this pid incarnation, to detect a recycled pid number. Null if unreadable. */
  startTime(pid: number): Promise<number | null>;
  /** TracerPid; 0 = untraced. Treat any non-zero as a refusal. */
  tracerPid(pid: number): Promise<number>;
  /** stat() of a path for the ownership/setuid/writability chain. Null if unreadable. */
  statPath(targetPath: string): Promise<ProcStat | null>;
  /** Null when unavailable; callers then rely on the startTime re-check. */
  pidfdOpen(pid: number): Promise<PidHandle | null>;
  /** Real and effective uid. Readable even for a setuid process, unlike exe/environ/maps. */
  uids(pid: number): Promise<{ real: number; effective: number } | null>;
  /** Set by the KERNEL from the executed file's name, unlike argv[0]. Null if unreadable. */
  comm(pid: number): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

/**
 * Fields of /proc/<pid>/stat after comm. comm may contain spaces and parens, so
 * split at the LAST ')'. fields[0] is proc(5) field 3: [1] ppid, [19] starttime.
 */
async function readStatFields(pid: number): Promise<string[] | null> {
  let raw: string;
  try {
    raw = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open === -1 || close === -1 || close < open) return null;
  const rest = raw.slice(close + 1).trim();
  if (!rest) return null;
  return rest.split(/\s+/);
}

async function linuxPpid(pid: number): Promise<number | null> {
  const fields = await readStatFields(pid);
  if (!fields || fields.length < 2) return null;
  const ppid = Number.parseInt(fields[1], 10);
  return Number.isInteger(ppid) ? ppid : null;
}

async function linuxStartTime(pid: number): Promise<number | null> {
  const fields = await readStatFields(pid);
  if (!fields || fields.length < 20) return null;
  const starttime = Number.parseInt(fields[19], 10);
  return Number.isInteger(starttime) ? starttime : null;
}

async function linuxTracerPid(pid: number): Promise<number> {
  try {
    const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^TracerPid:\s*(\d+)/m);
    // Unreadable: fail closed (report traced).
    if (!match) return -1;
    return Number.parseInt(match[1], 10);
  } catch {
    return -1;
  }
}

async function linuxExePath(pid: number): Promise<string | null> {
  try {
    return await fs.readlink(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
}

/** `Uid:` line: real, effective, ... . status stays readable for a setuid-root process. */
async function linuxUids(pid: number): Promise<{ real: number; effective: number } | null> {
  try {
    const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^Uid:\s*(\d+)\s+(\d+)/m);
    if (!match) return null;
    return { real: Number.parseInt(match[1], 10), effective: Number.parseInt(match[2], 10) };
  } catch {
    return null;
  }
}

async function linuxComm(pid: number): Promise<string | null> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/comm`, 'utf8');
    return raw.replace(/\n$/, '');
  } catch {
    return null;
  }
}

function splitNulRecords(buf: Buffer): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      if (i > start) out.push(buf.toString('utf8', start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.toString('utf8', start));
  return out;
}

async function linuxCmdline(pid: number): Promise<string[] | null> {
  try {
    const buf = await fs.readFile(`/proc/${pid}/cmdline`);
    return splitNulRecords(buf);
  } catch {
    return null;
  }
}

async function linuxEnviron(pid: number): Promise<Map<string, string> | null> {
  try {
    const buf = await fs.readFile(`/proc/${pid}/environ`);
    const entries = splitNulRecords(buf);
    const map = new Map<string, string>();
    for (const entry of entries) {
      const eq = entry.indexOf('=');
      if (eq === -1) continue;  // malformed entry
      map.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
    return map;
  } catch {
    return null;
  }
}

async function statPathImpl(targetPath: string): Promise<ProcStat | null> {
  try {
    const st = await fs.stat(targetPath);
    return { uid: st.uid, mode: st.mode, isFile: st.isFile(), isDirectory: st.isDirectory() };
  } catch {
    return null;
  }
}

// pidfd_open (Linux 5.3+, glibc 2.36+), loaded lazily; disabled after any failure
// and the startTime re-check covers it.
type PidfdOpenFn = (pid: number, flags: number) => number;
let pidfdOpenFn: PidfdOpenFn | null | undefined;
function loadPidfdOpen(): PidfdOpenFn | null {
  if (pidfdOpenFn !== undefined) return pidfdOpenFn;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi');
    const libc = koffi.load('libc.so.6');
    const fn = libc.func('int pidfd_open(int pid, unsigned int flags)') as PidfdOpenFn;
    pidfdOpenFn = fn;
    return fn;
  } catch {
    pidfdOpenFn = null;
    return null;
  }
}

async function linuxPidfdOpen(pid: number): Promise<PidHandle | null> {
  const fn = loadPidfdOpen();
  if (!fn) return null;
  try {
    const fd = fn(pid, 0);
    if (fd < 0) return null;
    let closed = false;
    return {
      close(): void {
        if (closed) return;
        closed = true;
        // Callback close so the main thread never blocks; errors mean it is already gone.
        require('fs').close(fd, () => {});
      },
    };
  } catch {
    return null;
  }
}

const linuxReader: ProcReader = {
  exePath: linuxExePath,
  cmdline: linuxCmdline,
  environ: linuxEnviron,
  ppid: linuxPpid,
  startTime: linuxStartTime,
  tracerPid: linuxTracerPid,
  statPath: statPathImpl,
  pidfdOpen: linuxPidfdOpen,
  uids: linuxUids,
  comm: linuxComm,
};

// ---------------------------------------------------------------------------
// macOS: UNVERIFIED on a real Mac and switched off by MAC_ENABLED.
// ---------------------------------------------------------------------------

/**
 * Do not flip without proving, on a real Mac with SIP on, that a non-ancestor
 * same-uid process can read argv and environ via sysctl(KERN_PROCARGS2).
 */
export const MAC_ENABLED = false;

const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_PID = 1;
const KERN_PROCARGS2 = 49;

interface SysctlFns {
  sysctl: (name: number[], namelen: number, oldp: Buffer | null, oldlenp: Buffer, newp: unknown, newlen: number) => number;
}

let sysctlFns: SysctlFns | null = null;
function loadSysctl(): SysctlFns {
  if (sysctlFns) return sysctlFns;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const koffi = require('koffi');
  const lib = koffi.load('libSystem.B.dylib');
  const sysctl = lib.func(
    'int sysctl(_In_ int *name, unsigned int namelen, _Out_ void *oldp, _Inout_ unsigned long *oldlenp, void *newp, unsigned long newlen)',
  );
  sysctlFns = { sysctl };
  return sysctlFns;
}

/** Raw KERN_PROCARGS2 bytes. Null on any failure: unreadable must fail closed. */
async function macProcArgs2(pid: number): Promise<Buffer | null> {
  try {
    const { sysctl } = loadSysctl();
    const name = [CTL_KERN, KERN_PROCARGS2, pid];
    // First call gets the required size.
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeUInt32LE(0, 0);
    let rc = sysctl(name, name.length, null, lenBuf, null, 0);
    if (rc !== 0) return null;
    const size = lenBuf.readUInt32LE(0);
    if (size <= 0) return null;
    const outBuf = Buffer.alloc(size);
    const lenBuf2 = Buffer.alloc(8);
    lenBuf2.writeUInt32LE(size, 0);
    rc = sysctl(name, name.length, outBuf, lenBuf2, null, 0);
    if (rc !== 0) return null;
    return outBuf.subarray(0, lenBuf2.readUInt32LE(0));
  } catch {
    return null;
  }
}

/** Splits the raw NUL-delimited layout into argv and environ; never text-parsed. */
function parseProcArgs2(buf: Buffer): { argv: string[]; environ: Map<string, string> } | null {
  if (buf.length < 4) return null;
  const argc = buf.readInt32LE(0);
  // Layout: argc(int32) | exec_path NUL | padding NULs | argv[0..argc-1] NUL | environ NUL ... | NULs
  let offset = 4;
  // Skip the saved exec_path.
  const execEnd = buf.indexOf(0, offset);
  if (execEnd === -1) return null;
  offset = execEnd + 1;
  // Skip NUL padding.
  while (offset < buf.length && buf[offset] === 0) offset++;
  const records = splitNulRecords(buf.subarray(offset));
  const argv = records.slice(0, argc);
  const environMap = new Map<string, string>();
  for (const entry of records.slice(argc)) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    environMap.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return { argv, environ: environMap };
}

async function macCmdline(pid: number): Promise<string[] | null> {
  const buf = await macProcArgs2(pid);
  if (!buf) return null;
  const parsed = parseProcArgs2(buf);
  return parsed ? parsed.argv : null;
}

async function macEnviron(pid: number): Promise<Map<string, string> | null> {
  const buf = await macProcArgs2(pid);
  if (!buf) return null;
  const parsed = parseProcArgs2(buf);
  return parsed ? parsed.environ : null;
}

// kinfo_proc byte offsets from the Darwin headers; unverified on a real machine.
const KINFO_PROC_SIZE_HINT = 648; // sizeof(struct kinfo_proc) on x86_64/arm64 Darwin
const KP_EPROC_PPID_OFFSET = 560; // kp_eproc.e_ppid
const KP_PROC_STARTTIME_OFFSET = 16; // kp_proc.p_starttime (struct timeval, first field tv_sec)

async function macKinfoProc(pid: number): Promise<Buffer | null> {
  try {
    const { sysctl } = loadSysctl();
    const name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid];
    const outBuf = Buffer.alloc(KINFO_PROC_SIZE_HINT);
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeUInt32LE(KINFO_PROC_SIZE_HINT, 0);
    const rc = sysctl(name, name.length, outBuf, lenBuf, null, 0);
    if (rc !== 0) return null;
    const gotLen = lenBuf.readUInt32LE(0);
    if (gotLen <= 0) return null;
    return outBuf.subarray(0, gotLen);
  } catch {
    return null;
  }
}

async function macPpid(pid: number): Promise<number | null> {
  const buf = await macKinfoProc(pid);
  if (!buf || buf.length < KP_EPROC_PPID_OFFSET + 4) return null;
  return buf.readInt32LE(KP_EPROC_PPID_OFFSET);
}

async function macStartTime(pid: number): Promise<number | null> {
  const buf = await macKinfoProc(pid);
  if (!buf || buf.length < KP_PROC_STARTTIME_OFFSET + 8) return null;
  // An opaque value compared for equality, not a wall-clock time.
  return Number(buf.readBigInt64LE(KP_PROC_STARTTIME_OFFSET));
}

async function macExePath(pid: number): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi');
    const lib = koffi.load('libSystem.B.dylib');
    const proc_pidpath = lib.func('int proc_pidpath(int pid, _Out_ char *buffer, uint32_t buffersize)');
    const buf = Buffer.alloc(4096);
    const n = proc_pidpath(pid, buf, buf.length);
    if (n <= 0) return null;
    return buf.toString('utf8', 0, n);
  } catch {
    return null;
  }
}

// P_TRACED is not read. Returning 0 would silently pass a tracer, so this fails
// closed (-1) until implemented.
async function macTracerPid(_pid: number): Promise<number> {
  return -1;  // fail closed
}

// uid/comm are unimplemented on macOS: fail closed.
async function macUids(_pid: number): Promise<{ real: number; effective: number } | null> {
  return null;
}
async function macComm(_pid: number): Promise<string | null> {
  return null;
}

const darwinReader: ProcReader = {
  exePath: macExePath,
  cmdline: macCmdline,
  environ: macEnviron,
  ppid: macPpid,
  startTime: macStartTime,
  tracerPid: macTracerPid,
  statPath: statPathImpl,
  // No pidfd on macOS; the startTime re-check applies.
  pidfdOpen: async () => null,
  uids: macUids,
  comm: macComm,
};

const unsupportedReader: ProcReader = {
  exePath: async () => null,
  cmdline: async () => null,
  environ: async () => null,
  ppid: async () => null,
  startTime: async () => null,
  tracerPid: async () => -1,
  statPath: statPathImpl,
  pidfdOpen: async () => null,
  uids: async () => null,
  comm: async () => null,
};

/** The real platform ProcReader. */
export function createProcReader(platform: NodeJS.Platform = process.platform): ProcReader {
  if (platform === 'linux') return linuxReader;
  if (platform === 'darwin') return darwinReader;
  return unsupportedReader;
}
