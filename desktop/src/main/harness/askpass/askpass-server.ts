// The unix-socket server askpass.cjs connects to: socket lifecycle (create,
// self-test, tear down) and protocol (handshake, kernel peer pid, verify.ts, raise
// an ask). All fs/socket work is async: a connection reaches this from the app.
'use strict';

import { EventEmitter } from 'events';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { log } from '../../logger';
import { relistenIfDeleted } from '../../socket-repair';
import { peerCredPid, selfTest as peerCredSelfTest, type PeerCred } from './peer-cred';
import { verifyAskpassPeer, type VerifyResult } from './verify';
import { createProcReader, type ProcReader, type PidHandle } from './proc-info';
import type { RunningCalls } from './running-calls';

const MAX_LINE_BYTES = 256;

// Five-step protocol, not "verify once": the helper's hardening
// (prctl PR_SET_DUMPABLE 0 / PT_DENY_ATTACH) also stops THIS server reading its
// /proc exe and environ. So: connect unhardened, verify, {"harden":true},
// {"hardened":true}, re-check (TracerPid, starttime, environ now unreadable), and
// only then raise an ask.
//
// RESIDUAL RISK, not closed: a tracer that attaches AND detaches between the two
// TracerPid reads is missed. Yama scope 1 limits attach to an ancestor, and the
// window is milliseconds.
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_HARDEN_TIMEOUT_MS = 5_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 5_000;

/** Best-effort: failing to release a pid pin never fails anything else. */
function closePin(pin: PidHandle | null): void {
  try {
    pin?.close();
  } catch {
    // best-effort
  }
}

/** Emitted after a refusal whose Bash call could be identified. */
export interface AskpassRefusedEvent {
  toolCallId: string;
  sessionId: string;
  /** A reason code, never an environment value or anything secret. */
  reason: string;
}

export interface AskpassAskEvent {
  askId: string;
  sudoPid: number;
  sudoArgv: string[];
  /** The exact sudo path verify.ts validated; `-K` must target it, never a PATH lookup. */
  sudoExePath: string;
  callRoot: number;
  via?: string;
  toolCallId: string;
  sessionId: string;
  specialist?: string;
  /** Earlier asks from this same sudo process; 0 on the first. */
  attempt: number;
}

interface PendingAsk {
  socket: net.Socket;
  sudoPid: number;
  callRoot: number;
  /**
   * pidfd pin on the helper, held for the whole pending ask so the pid cannot be
   * recycled. Closed by deliver/refuse/withdrawal. Null without pidfd_open.
   */
  helperPin: PidHandle | null;
}

export interface AskpassServerConfig {
  /** `process.execPath`; the helper's exe must equal it. */
  execPath: string;
  /** Real path of the shipped `askpass.cjs`. */
  helperScriptRealpath: string;
  runningCalls: RunningCalls;
  /** Test override. */
  reader?: ProcReader;
  /** Test override. */
  platform?: NodeJS.Platform;
  /** Test override for the socket directory. */
  socketDirOverride?: string;
  /** Test seam, defaults to verifyAskpassPeer. Must honor the AbortSignal. */
  verify?: (pid: number, signal?: AbortSignal) => Promise<VerifyResult>;
  /** Test seam for the kernel peer-pid lookup. */
  resolvePeerPid?: (socket: net.Socket) => PeerCred | null;
  /** Test overrides for the three 5s protocol timeouts (ms). */
  handshakeTimeoutMs?: number;
  hardenTimeoutMs?: number;
  verifyTimeoutMs?: number;
}

function defaultSocketDir(platform: NodeJS.Platform): string {
  if (platform === 'linux' && process.env.XDG_RUNTIME_DIR) {
    return path.join(process.env.XDG_RUNTIME_DIR, 'youcoded');
  }
  // Fallback without XDG_RUNTIME_DIR (always on macOS). Never runs on win32.
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `youcoded-${uid}`);
}

export class AskpassServer extends EventEmitter {
  private readonly config: AskpassServerConfig;
  private readonly reader: ProcReader;
  private readonly platform: NodeJS.Platform;
  private readonly verify: (pid: number, signal?: AbortSignal) => Promise<VerifyResult>;
  private readonly resolvePeerPid: (socket: net.Socket) => PeerCred | null;
  private readonly handshakeTimeoutMs: number;
  private readonly hardenTimeoutMs: number;
  private readonly verifyTimeoutMs: number;

  private server: net.Server | null = null;
  // Servers replaced by ensureListening(): kept open until teardown (socket-repair.ts).
  private retired: net.Server[] = [];
  private socketPathValue: string | null = null;
  private _available = false;
  private readonly pending = new Map<string, PendingAsk>();
  // Keyed by sudo pid; startTime tells a recycled pid from a retry. Entries are
  // swept once their call root exits.
  private readonly attemptsBySudoPid = new Map<number, { count: number; callRoot: number; startTime: number | null }>();

  constructor(config: AskpassServerConfig) {
    super();
    this.config = config;
    this.reader = config.reader ?? createProcReader(config.platform);
    this.platform = config.platform ?? process.platform;
    this.resolvePeerPid = config.resolvePeerPid ?? peerCredPid;
    this.handshakeTimeoutMs = config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.hardenTimeoutMs = config.hardenTimeoutMs ?? DEFAULT_HARDEN_TIMEOUT_MS;
    this.verifyTimeoutMs = config.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    this.verify =
      config.verify ??
      ((pid: number, signal?: AbortSignal) =>
        verifyAskpassPeer(pid, {
          reader: this.reader,
          execPath: config.execPath,
          helperScriptRealpath: config.helperScriptRealpath,
          runningCalls: config.runningCalls,
          platform: this.platform,
          signal,
        }));
  }

  /**
   * True only for a self-tested listening socket. Check before handing SUDO_ASKPASS
   * to a spawn. There is no fallback to a self-reported pid.
   */
  get available(): boolean {
    return this._available;
  }

  get socketPath(): string | null {
    return this.socketPathValue;
  }

  /**
   * Creates the dir (0700) and socket (0600), then self-tests. Never throws; on
   * failure `available` stays false and sudo fails as it would without the app.
   */
  async start(): Promise<void> {
    const dir = this.config.socketDirOverride ?? defaultSocketDir(this.platform);
    try {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      // mkdir's mode is filtered by umask; force the exact bits.
      await fs.promises.chmod(dir, 0o700);
    } catch (err) {
      log('WARN', 'AskpassServer', 'could not create socket directory', { error: String(err) });
      return;
    }

    // Crashed runs leave dead sockets behind; sweep them.
    await this.sweepDeadSockets(dir);

    // Pid in the name so app instances never collide.
    const socketPath = path.join(dir, `askpass-${process.pid}.sock`);
    this.socketPathValue = socketPath;

    try {
      await fs.promises.unlink(socketPath);
    } catch {
      // ENOENT is expected; listen() reports anything else.
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    const listenResult = await new Promise<boolean>((resolve) => {
      server.once('error', (err) => {
        log('WARN', 'AskpassServer', 'listen failed', { error: String(err) });
        resolve(false);
      });
      server.listen(socketPath, () => resolve(true));
    });
    if (!listenResult) {
      this.server = null;
      return;
    }

    try {
      await fs.promises.chmod(socketPath, 0o600);
    } catch (err) {
      log('WARN', 'AskpassServer', 'could not chmod socket to 0600', { error: String(err) });
      await this.teardown();
      return;
    }

    const selfTestOk = await peerCredSelfTest(socketPath);
    if (!selfTestOk) {
      // No fallback identity check, ever.
      log('WARN', 'AskpassServer', 'startup self-test failed: kernel peer-pid resolution is not trustworthy on this build; askpass will not be offered');
      await this.teardown();
      return;
    }

    this._available = true;
  }

  /**
   * Re-creates a socket whose file was deleted (/tmp cleanup mid-run): every
   * session's Bash env holds this path for the whole run. Called per new session.
   */
  async ensureListening(): Promise<void> {
    if (!this._available || !this.server) return;
    const fresh = await relistenIfDeleted(this.socketPathValue, () => net.createServer((socket) => this.handleConnection(socket)),
      { fileMode: 0o600, platform: this.platform, stillWanted: () => this._available && this.server !== null });
    if (!fresh || !this.server) return;
    this.retired.push(this.server);
    this.server = fresh;
    log('WARN', 'AskpassServer', 'socket file was missing (something deleted it) — re-created it', { path: this.socketPathValue });
  }

  /**
   * Removes only `askpass-<pid>.sock` whose pid is provably dead (ESRCH).
   * Best-effort, never fails start().
   */
  private async sweepDeadSockets(dir: string): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(dir);
    } catch (err) {
      log('WARN', 'AskpassServer', 'could not list socket directory for the dead-socket sweep', { error: String(err) });
      return;
    }
    const SOCKET_NAME = /^askpass-(\d+)\.sock$/;
    for (const name of entries) {
      const match = SOCKET_NAME.exec(name);
      if (!match) continue;  // never touch anything outside our own naming scheme
      const pid = Number(match[1]);
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (err) {
        // EPERM means alive (another user's): never delete.
        alive = (err as NodeJS.ErrnoException).code !== 'ESRCH';
      }
      if (alive) continue;
      try {
        await fs.promises.unlink(path.join(dir, name));
      } catch {
        // already gone
      }
    }
  }

  private async teardown(): Promise<void> {
    const server = this.server;
    this.server = null;
    this._available = false;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const r of this.retired.splice(0)) r.close();
    if (this.socketPathValue) {
      try {
        await fs.promises.unlink(this.socketPathValue);
      } catch {
        // already gone
      }
    }
  }

  /** Refuses every pending ask and removes the socket. Safe if start() never succeeded. */
  async stop(): Promise<void> {
    for (const askId of Array.from(this.pending.keys())) {
      this.refuse(askId);
    }
    this.attemptsBySudoPid.clear();
    await this.teardown();
  }

  /**
   * Sends the password and zeroes every buffer that held it, the caller's included.
   * False if `askId` is unknown.
   */
  deliver(askId: string, password: Buffer): boolean {
    const ask = this.pending.get(askId);
    if (!ask) return false;
    this.pending.delete(askId);
    closePin(ask.helperPin);  // the ask is settling: release the pin
    const reply = buildOkReplyBuffer(password);
    try {
      ask.socket.write(reply);
      ask.socket.end();
    } catch {
      // Zero the buffers even if the write failed.
    } finally {
      reply.fill(0);
      password.fill(0);
    }
    return true;
  }

  /** Answers {"ok":false}. False if `askId` is unknown. */
  refuse(askId: string): boolean {
    const ask = this.pending.get(askId);
    if (!ask) return false;
    this.pending.delete(askId);
    closePin(ask.helperPin);
    this.writeRefusal(ask.socket);
    return true;
  }

  private writeRefusal(socket: net.Socket): void {
    try {
      socket.write('{"ok":false}\n');
      socket.end();
    } catch {
      // socket already gone
    }
  }

  private handleConnection(socket: net.Socket): void {
    const state: LineReadState = { buffer: Buffer.alloc(0) };

    const onClose = () => {
      // Only fully verified connections are in `pending`, so earlier deaths are a no-op.
      for (const [askId, ask] of this.pending) {
        if (ask.socket === socket) {
          this.pending.delete(askId);
          closePin(ask.helperPin);
          this.emit('withdrawn', askId);
          break;
        }
      }
    };
    socket.on('close', onClose);
    socket.on('error', () => {
      // 'close' follows and does the withdrawal.
    });

    void this.runProtocol(socket, state);
  }

  /**
   * Reads one line, honoring already-buffered bytes. Rejects on byte cap,
   * close/error or timeout.
   */
  private readLine(socket: net.Socket, state: LineReadState, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const tryExtract = (): string | null => {
        const newline = state.buffer.indexOf(0x0a);
        if (newline === -1) return null;
        const line = state.buffer.subarray(0, newline).toString('utf8');
        state.buffer = state.buffer.subarray(newline + 1);
        return line;
      };

      const already = tryExtract();
      if (already !== null) {
        resolve(already);
        return;
      }

      let timer: NodeJS.Timeout;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('close', onDone);
        socket.off('error', onDone);
      };
      const onData = (chunk: Buffer) => {
        state.buffer = Buffer.concat([state.buffer, chunk]);
        if (state.buffer.length > MAX_LINE_BYTES) {
          cleanup();
          reject(new Error('line exceeded byte cap'));
          return;
        }
        const line = tryExtract();
        if (line !== null) {
          cleanup();
          resolve(line);
        }
      };
      const onDone = () => {
        cleanup();
        reject(new Error('socket closed before a line arrived'));
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('timed out waiting for a line'));
      }, timeoutMs);
      socket.on('data', onData);
      socket.once('close', onDone);
      socket.once('error', onDone);
    });
  }

  /**
   * Early returns destroy the socket (garbage/timeout) or write {"ok":false}.
   * The helper pin is closed on every exit unless `pending` took ownership.
   */
  private async runProtocol(socket: net.Socket, state: LineReadState): Promise<void> {
    let helperPin: PidHandle | null = null;
    let pinOwnedByPending = false;
    try {
      // Step 1: handshake. It carries no identity; any pid the peer claims is ignored.
      let handshakeLine: string;
      try {
        handshakeLine = await this.readLine(socket, state, this.handshakeTimeoutMs);
      } catch {
        this.destroy(socket);
        return;
      }
      let handshake: unknown;
      try {
        handshake = JSON.parse(handshakeLine);
      } catch {
        this.destroy(socket);
        return;
      }
      if (!handshake || typeof handshake !== 'object' || (handshake as { v?: unknown }).v !== 2) {
        this.destroy(socket);
        return;
      }

      // Step 2: kernel peer pid, then verify.ts. This must finish before hardening,
      // while exe and environ are still readable.
      const cred = this.resolvePeerPid(socket);
      if (!cred) {
        log('WARN', 'AskpassServer', 'refused: could not resolve kernel peer pid for a connection');
        this.writeRefusal(socket);
        return;
      }

      // Pin before reading anything else, to cover hardening and the re-check.
      // verify.ts takes its own separate pin.
      helperPin = await this.reader.pidfdOpen(cred.pid).catch(() => null);

      // Pre-harden baseline for step 5.
      const helperStartTimeBeforeHarden = await this.reader.startTime(cred.pid);

      // Abort so a timed-out verify() actually stops.
      const verifyController = new AbortController();
      let result: VerifyResult;
      try {
        result = await withTimeout(
          this.verify(cred.pid, verifyController.signal),
          this.verifyTimeoutMs,
          'verify',
          () => verifyController.abort(),
        );
      } catch {
        this.writeRefusal(socket);
        void this.reportRefusal(cred.pid, 'verify-timeout');
        return;
      }
      if (!result.ok) {
        log('WARN', 'AskpassServer', 'refused askpass connection', { reason: result.reason });
        this.writeRefusal(socket);
        void this.reportRefusal(cred.pid, result.reason);
        return;
      }
      if (helperStartTimeBeforeHarden === null) {
        // No baseline means step 5 would pass vacuously: refuse.
        this.writeRefusal(socket);
        return;
      }

      // The call may have exited since verify.ts looked.
      const callEntry = this.config.runningCalls.lookup(result.callRoot);
      if (!callEntry) {
        log('WARN', 'AskpassServer', 'refused: call root exited before the ask could be raised');
        this.writeRefusal(socket);
        return;
      }

      // Step 3: tell the helper to harden; everything needed has been read.
      try {
        socket.write('{"harden":true}\n');
      } catch {
        this.destroy(socket);
        return;
      }

      // Step 4: wait for confirmation.
      let hardenedLine: string;
      try {
        hardenedLine = await this.readLine(socket, state, this.hardenTimeoutMs);
      } catch {
        this.destroy(socket);
        return;
      }
      let hardened: unknown;
      try {
        hardened = JSON.parse(hardenedLine);
      } catch {
        this.destroy(socket);
        return;
      }
      if (!hardened || typeof hardened !== 'object' || (hardened as { hardened?: unknown }).hardened !== true) {
        this.writeRefusal(socket);
        return;
      }

      // Step 5: TracerPid 0, same starttime, and environ now unreadable (proof that
      // hardening took effect). Order matters: environ() is null on ANY failure, so it
      // only proves something once the process is confirmed alive and unchanged.
      const tracerPidAfter = await this.reader.tracerPid(cred.pid);
      if (tracerPidAfter !== 0) {
        this.writeRefusal(socket);
        void this.reportRefusal(cred.pid, 'traced');
        return;
      }
      const startTimeAfter = await this.reader.startTime(cred.pid);
      if (startTimeAfter === null || startTimeAfter !== helperStartTimeBeforeHarden) {
        this.writeRefusal(socket);
        return;
      }
      // Linux only; macOS is refused earlier while MAC_ENABLED is false.
      if (this.platform === 'linux') {
        const environAfterHarden = await this.reader.environ(cred.pid);
        if (environAfterHarden !== null) {
          log('WARN', 'AskpassServer', 'refused: helper did not actually become non-dumpable');
          this.writeRefusal(socket);
          void this.reportRefusal(cred.pid, 'not-hardened');
          return;
        }
      }

      // Only now raise the ask. Nothing times out past here: the user may take any time.
      for (const [sp, info] of this.attemptsBySudoPid) {
        if (!this.config.runningCalls.lookup(info.callRoot)) this.attemptsBySudoPid.delete(sp);
      }
      // "Same sudo retrying" needs a matching fresh startTime; anything else is attempt 0.
      const sudoStartTimeNow = await this.reader.startTime(result.sudoPid);
      const prior = this.attemptsBySudoPid.get(result.sudoPid);
      const isContinuation = prior !== undefined && sudoStartTimeNow !== null && prior.startTime === sudoStartTimeNow;
      const attempt = isContinuation ? prior.count : 0;
      this.attemptsBySudoPid.set(result.sudoPid, {
        count: attempt + 1,
        callRoot: result.callRoot,
        startTime: sudoStartTimeNow,
      });

      const askId = randomUUID();
      pinOwnedByPending = true;  // from here deliver/refuse/withdraw own closing the pin
      this.pending.set(askId, { socket, sudoPid: result.sudoPid, callRoot: result.callRoot, helperPin });

      const event: AskpassAskEvent = {
        askId,
        sudoPid: result.sudoPid,
        sudoArgv: result.sudoArgv,
        sudoExePath: result.sudoExePath,
        callRoot: result.callRoot,
        via: result.via,
        toolCallId: callEntry.toolCallId,
        sessionId: callEntry.sessionId,
        specialist: callEntry.specialist,
        attempt,
      };
      this.emit('ask', event);
    } finally {
      if (!pinOwnedByPending) closePin(helperPin);
    }
  }

  /**
   * Never fail silently: find the Bash call the refused helper belongs to and emit
   * 'refused' for the command's result. Grants nothing, but still checks startTime
   * so a recycled root pid cannot match.
   */
  private async reportRefusal(pid: number, reason: string): Promise<void> {
    try {
      let p: number | null = pid;
      for (let i = 0; i < 64 && p !== null && p > 1; i++) {
        const entry = this.config.runningCalls.lookup(p);
        if (entry) {
          if ((await this.reader.startTime(p)) !== entry.startTime) return;
          const event: AskpassRefusedEvent = { toolCallId: entry.toolCallId, sessionId: entry.sessionId, reason };
          this.emit('refused', event);
          return;
        }
        p = await this.reader.ppid(p);
      }
    } catch {
      // informational only
    }
  }

  private destroy(socket: net.Socket): void {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }
}

interface LineReadState {
  buffer: Buffer;
}

/** Rejects after `ms`, calling onTimeout first so the abandoned work can be cancelled. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out`));
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * JSON-escapes bytes without making a string. Only ASCII bytes need escaping, so
 * multi-byte UTF-8 is never split. The caller zeroes input and output.
 */
function jsonEscapeBytes(input: Buffer): Buffer {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (b !== 0x22 && b !== 0x5c && b >= 0x20) continue;
    if (i > start) parts.push(input.subarray(start, i));
    if (b === 0x22) parts.push(Buffer.from('\\"', 'ascii'));
    else if (b === 0x5c) parts.push(Buffer.from('\\\\', 'ascii'));
    else parts.push(Buffer.from('\\u' + b.toString(16).padStart(4, '0'), 'ascii'));
    start = i + 1;
  }
  if (start < input.length) parts.push(input.subarray(start));
  return parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0);
}

/** Builds the reply as a Buffer: a JS string holding the password could never be zeroed. */
function buildOkReplyBuffer(password: Buffer): Buffer {
  const prefix = Buffer.from('{"ok":true,"password":"', 'utf8');
  const suffix = Buffer.from('"}\n', 'utf8');
  const escaped = jsonEscapeBytes(password);
  const result = Buffer.concat([prefix, escaped, suffix]);
  escaped.fill(0);  // this intermediate copy holds the password
  return result;
}
