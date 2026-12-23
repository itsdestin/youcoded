// Kernel-verified identity of whoever connected to the askpass socket, the ONLY pid
// AskpassServer trusts: SO_PEERCRED/LOCAL_PEERPID is latched by the kernel at
// connect() and cannot be spoofed by anything the peer says.
'use strict';

import type { Socket } from 'net';

export interface PeerCred {
  pid: number;
  uid: number;
  gid: number;
}

// Lazy; plain require() resolves in the main process.
let koffiModule: unknown = null;
function koffi(): any {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (!koffiModule) koffiModule = require('koffi');
  return koffiModule;
}

let libcHandle: any = null;
function libc(): any {
  if (!libcHandle) libcHandle = koffi().load('libc.so.6');
  return libcHandle;
}

let libSystemHandle: any = null;
function libSystem(): any {
  if (!libSystemHandle) libSystemHandle = koffi().load('libSystem.B.dylib');
  return libSystemHandle;
}

const SOL_SOCKET = 1;
const SO_PEERCRED = 17; // Linux

const SOL_LOCAL = 0; // macOS
const LOCAL_PEERPID = 2; // macOS

let ucredType: unknown = null;
let linuxGetsockopt: ((fd: number, level: number, optname: number, optval: unknown, optlen: unknown) => number) | null = null;
function linuxGetsockoptFn(): NonNullable<typeof linuxGetsockopt> {
  if (linuxGetsockopt) return linuxGetsockopt;
  const k = koffi();
  // Linux's struct ucred: three 32-bit ints.
  ucredType = k.struct('ucred', { pid: 'int32_t', uid: 'uint32_t', gid: 'uint32_t' });
  const fn = libc().func(
    'int getsockopt(int sockfd, int level, int optname, _Out_ ucred *optval, _Inout_ uint32_t *optlen)',
  ) as NonNullable<typeof linuxGetsockopt>;
  linuxGetsockopt = fn;
  return fn;
}

let darwinGetsockopt: ((fd: number, level: number, optname: number, optval: unknown, optlen: unknown) => number) | null = null;
function darwinGetsockoptFn(): NonNullable<typeof darwinGetsockopt> {
  if (darwinGetsockopt) return darwinGetsockopt;
  const fn = libSystem().func(
    'int getsockopt(int sockfd, int level, int optname, _Out_ int32_t *optval, _Inout_ uint32_t *optlen)',
  ) as NonNullable<typeof darwinGetsockopt>;
  darwinGetsockopt = fn;
  return fn;
}

/**
 * Raw fd of a socket via the private `_handle.fd`, which a Node/Electron bump could
 * change silently: anything but a non-negative integer fails closed.
 */
function extractFd(socket: Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle;
  const fd = handle?.fd;
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0 || fd > 0xffff) return null;
  return fd;
}

function readLinuxPeerCred(fd: number): PeerCred | null {
  void ucredType;  // forces struct registration
  const fn = linuxGetsockoptFn();
  const out: { pid?: number; uid?: number; gid?: number } = {};
  const optlen = [12];  // sizeof(ucred)
  const rc = fn(fd, SOL_SOCKET, SO_PEERCRED, out, optlen);
  if (rc !== 0) return null;
  if (typeof out.pid !== 'number' || typeof out.uid !== 'number' || typeof out.gid !== 'number') return null;
  if (!Number.isInteger(out.pid) || out.pid <= 0) return null;
  return { pid: out.pid, uid: out.uid, gid: out.gid };
}

function readDarwinPeerPid(fd: number): PeerCred | null {
  const fn = darwinGetsockoptFn();
  const out = [0];
  const optlen = [4];  // sizeof(pid_t)
  const rc = fn(fd, SOL_LOCAL, LOCAL_PEERPID, out, optlen);
  if (rc !== 0) return null;
  const pid = out[0];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  // LOCAL_PEERPID gives no uid/gid.
  return { pid, uid: -1, gid: -1 };
}

/** Null (never throws) when unsupported or unreadable; callers must then refuse. */
export function peerCredPid(socket: Socket): PeerCred | null {
  const fd = extractFd(socket);
  if (fd === null) return null;
  try {
    if (process.platform === 'linux') return readLinuxPeerCred(fd);
    if (process.platform === 'darwin') return readDarwinPeerPid(fd);
    return null;
  } catch {
    return null;
  }
}

/**
 * Startup self-test: a loopback connection to our own socket must report this
 * process as its peer. Otherwise the mechanism cannot be trusted and the server
 * must not start; never fall back to a self-reported pid.
 */
export async function selfTest(socketPath: string): Promise<boolean> {
  const net: typeof import('net') = require('net');
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket: import('net').Socket = net.createConnection({ path: socketPath });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // already gone
      }
      resolve(ok);
    };
    socket.once('connect', () => {
      try {
        const cred = peerCredPid(socket);
        finish(cred !== null && cred.pid === process.pid);
      } catch {
        finish(false);
      }
    });
    socket.once('error', () => finish(false));
  });
}
