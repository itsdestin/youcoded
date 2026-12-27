import type { Duplex } from 'stream';
import net from 'net';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { HookEvent } from '../shared/types';
import { log } from './logger';
import { relistenIfDeleted } from './socket-repair';
import { chosenUpdates, offeredUpdates } from '../shared/cc-permission-updates';
import { takeAnswerNote } from './permission-answer-note';

const DEFAULT_PIPE_NAME = process.platform === 'win32'
  ? '\\\\.\\pipe\\claude-desktop-hooks'
  : path.join(os.tmpdir(), 'claude-desktop-hooks.sock');

/**
 * This instance's hook socket, shared by main.ts and headless-boot.ts.
 * Linux uses $XDG_RUNTIME_DIR: temp cleaners can delete a socket in /tmp while the app runs,
 * and new sessions then never count as started.
 */
export function hookPipeName(
  pid: number = process.pid,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') return `\\\\.\\pipe\\claude-desktop-hooks-${pid}`;
  if (platform === 'linux' && env.XDG_RUNTIME_DIR) {
    // path.posix: the test runs this branch on Windows too.
    return path.posix.join(env.XDG_RUNTIME_DIR, 'youcoded', `claude-desktop-hooks-${pid}.sock`);
  }
  // A per-user subfolder, created 0700 and checked before use (HookRelay.start).
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join(os.tmpdir(), `youcoded-${uid}`, `claude-desktop-hooks-${pid}.sock`);
}

/**
 * Which Claude Code process owns a session's hooks. A `claude` started inside a session
 * inherits CLAUDE_DESKTOP_SESSION_ID. A session has ONE Claude Code process for life, so the
 * CLAUDE_PID of its first SessionStart is the owner; other pids are nested. No pid fails OPEN.
 */
export class HookOwnerGate {
  private owners = new Map<string, string>();
  // First pid that sent a NON-SessionStart hook before any owner was claimed.
  private firstToolPid = new Map<string, string>();

  /** Only a SessionStart claims; before a claim everything passes. The real SessionStart can be
   *  lost (relay.js tries once), so a pid that sent tool hooks before any claim is claimed
   *  instead of a nested process's SessionStart. */
  accept(sessionId: string, claudePid: unknown, isSessionStart: boolean): boolean {
    if (!sessionId || typeof claudePid !== 'string' || !claudePid) return true;
    const owner = this.owners.get(sessionId);
    if (owner !== undefined) return owner === claudePid;
    if (!isSessionStart) {
      if (!this.firstToolPid.has(sessionId)) this.firstToolPid.set(sessionId, claudePid);
      return true;
    }
    const claimed = this.firstToolPid.get(sessionId) ?? claudePid;
    this.owners.set(sessionId, claimed);
    this.firstToolPid.delete(sessionId);
    return claimed === claudePid;
  }
}

// Ask timeouts, keep the margins: app hold 2h < relay backstop 2h30m < Claude Code hook
// timeout 3h. If CC's fires first there is NO decision and AskUserQuestion waits forever.
// Pinned by tests/permission-timeout-margins.test.ts. Machine sleep stretches the hold.
const APP_HOLD_MS = 7_200_000;

/** Why a held ask ended without a user decision (rides as payload._reason). */
type PermissionExpiryReason = 'app-timeout' | 'hook-closed';

/** The card sends `updatedPermissions` beside `decision`; the relay script passes Claude Code `decision` alone. */
function forRelay(answer: object, offered: readonly object[]): object {
  const { decision, updatedPermissions, ...rest } = answer as { decision?: { behavior?: string; updatedPermissions?: unknown }; updatedPermissions?: unknown };
  if (!decision) return answer;
  const { updatedPermissions: inside, ...plain } = decision;
  const updates = decision.behavior === 'allow' ? chosenUpdates(updatedPermissions ?? inside, offered) : [];
  return { ...rest, decision: updates.length ? { ...plain, updatedPermissions: updates } : plain };
}

export class HookRelay extends EventEmitter {
  private server: net.Server | null = null;
  private running = false;
  // requestId → held socket; sessionId lets hasPendingPermission() stop automated PTY writers.
  private pendingSockets = new Map<string, { socket: Duplex; sessionId: string; offered: object[] }>();
  private pipeName: string;
  private owners = new HookOwnerGate();
  private warnedForeign = new Set<string>();
  // Must be cleared on every path that ends an ask.
  private holdTimers = new Map<string, NodeJS.Timeout>();
  private sessionGate: ((sessionId: string) => boolean) | null = null;
  private readonly holdMs: number;
  // Listeners replaced by ensureListening(). NEVER closed while running: closing a Unix socket
  // server deletes the file at its path, which is now the replacement's.
  private retiredServers: net.Server[] = [];

  constructor(pipeName?: string, holdMs: number = APP_HOLD_MS) {
    super();
    this.pipeName = pipeName || DEFAULT_PIPE_NAME;
    this.holdMs = holdMs;
  }

  /** An ask from a session this app does not own passes back to Claude Code undecided. */
  setSessionGate(gate: (sessionId: string) => boolean): void {
    this.sessionGate = gate;
  }

  private clearHold(requestId: string): void {
    const t = this.holdTimers.get(requestId);
    if (t) { clearTimeout(t); this.holdTimers.delete(requestId); }
  }

  /** On expiry the app answers with a labelled deny. */
  private armHold(requestId: string, sessionId: string): void {
    this.holdTimers.set(requestId, setTimeout(() => {
      this.holdTimers.delete(requestId);
      const hours = Math.round(this.holdMs / 3_600_000);
      // The nested { decision } shape is required by relay-blocking.js. The model reads
      // the message verbatim.
      const delivered = this.respond(requestId, {
        decision: {
          behavior: 'deny',
          message: `YouCoded auto-denied this request after ${hours} hour${hours === 1 ? '' : 's'} with no response — ask again if it is still needed.`,
        },
      });
      // respond() removes the entry before 'close', so app endings emit their own reason —
      // only if the deny was actually written.
      if (delivered) {
        const reason: PermissionExpiryReason = 'app-timeout';
        this.emit('permission-expired', sessionId, requestId, reason);
      }
    }, this.holdMs));
  }

  private parseHookPayload(data: string): HookEvent {
    const parsed = JSON.parse(data);
    return {
      type: parsed.hook_event_name || 'unknown',
      // Our injected id wins over Claude Code's session_id.
      sessionId: parsed._desktop_session_id || parsed.session_id || '',
      payload: parsed,
      timestamp: Date.now(),
    };
  }

  private createServer(): net.Server {
    return net.createServer((socket) => this.accept(socket));
  }

  /** Serves one hook connection; also called with streams bridged from the iPhone box (claude-box.ts). */
  accept(socket: Duplex): void {
    {
      let data = '';
      let processed = false;
      socket.setEncoding('utf8');

      socket.on('error', (err) => {
        log('WARN', 'HookRelay', 'Socket error', { error: String(err.message) });
      });

      const processPayload = (payload: string) => {
        if (processed) return;
        processed = true;
        try {
          const parsed = JSON.parse(payload);
          const event = this.parseHookPayload(payload);

          // Nested `claude` (see HookOwnerGate): dropped. Ending with no reply lets it fall
          // back to its own permission prompt.
          if (parsed._desktop_session_id && !this.owners.accept(parsed._desktop_session_id, parsed._claude_pid, parsed.hook_event_name === 'SessionStart')) {
            // Once per nested process, not per hook — a nested session fires many.
            const key = `${parsed._desktop_session_id}:${parsed._claude_pid}`;
            if (!this.warnedForeign.has(key)) {
              this.warnedForeign.add(key);
              log('WARN', 'HookRelay', 'ignoring hooks from a nested claude process', {
                sessionId: parsed._desktop_session_id, event: parsed.hook_event_name, pid: parsed._claude_pid,
              });
            }
            socket.end();
            return;
          }

          if (parsed.hook_event_name === 'PermissionRequest'
              && this.sessionGate && !this.sessionGate(event.sessionId)) {
            // Not ours, so no card can show it: end WITHOUT writing and Claude Code shows its
            // own prompt at once. Never deny it. Session ids are registered before the
            // process starts, so an owned session is never missed here.
            log('INFO', 'HookRelay', 'Passing through an ask for a session this app does not own', { sessionId: event.sessionId });
            socket.end();
            return;
          }

          if (parsed.hook_event_name === 'PermissionRequest') {
            // Held open: relay-blocking.js is waiting for a response.
            const requestId = randomUUID();
            this.pendingSockets.set(requestId, { socket, sessionId: event.sessionId, offered: offeredUpdates(parsed.permission_suggestions) });
            event.payload._requestId = requestId;
            this.emit('hook-event', event);
            // Armed AFTER the emit: main.ts auto-approves some asks inside it.
            if (this.pendingSockets.has(requestId)) this.armHold(requestId, event.sessionId);

            // An entry still present here means the far end closed first ('hook-closed'):
            // Claude Code's own menu may still be on screen, so the card keeps waiting.
            socket.on('close', () => {
              this.clearHold(requestId);
              const wasOpen = this.pendingSockets.delete(requestId);
              if (wasOpen) {
                this.emit('permission-expired', event.sessionId, requestId, 'hook-closed');
              }
            });
          } else {
            this.emit('hook-event', event);
            socket.end();
          }
        } catch (err: any) {
          log('WARN', 'HookRelay', 'Invalid hook payload', { error: String(err.message) });
          socket.end();
        }
      };

      socket.on('data', (chunk) => {
        data += chunk;
        let nlIndex: number;
        while ((nlIndex = data.indexOf('\n')) >= 0) {
          processPayload(data.substring(0, nlIndex));
          data = data.substring(nlIndex + 1);
        }
      });

      socket.on('end', () => {
        // No newline was sent.
        if (data.length > 0) {
          processPayload(data);
        }
      });
    }
  }

  async start(): Promise<void> {
    await this.ensureSocketDir();
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.tryListen();
        return;
      } catch (err: any) {
        if (err.code === 'EADDRINUSE' && attempt < 2) {
          // Stale pipe from a previous process.
          await this.forceReleasePipe();
        } else {
          throw err;
        }
      }
    }
  }

  private tryListen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = this.createServer();
      this.server.listen(this.pipeName, () => {
        this.running = true;
        resolve();
      });
      this.server.on('error', reject);
    });
  }

  /** The runtime folder may not exist yet; mode applies only to folders created here. */
  private async ensureSocketDir(): Promise<void> {
    if (process.platform === 'win32') return;
    const dir = path.dirname(this.pipeName);
    try {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      // listen() reports the real failure if the folder is truly unusable.
      log('WARN', 'HookRelay', 'could not create the hook socket folder', { error: String(err) });
    }
    // The socket answers permission asks, so its folder must be private to this user:
    // fail closed (start() throws) on a foreign one, tighten a loose one of ours.
    try {
      const st = await fs.promises.lstat(dir);
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) {
        throw new Error(`hook socket folder ${dir} is not private to this user`);
      }
      // Never chmod a folder this app did not name.
      if ((st.mode & 0o077) !== 0) {
        if (/^youcoded/.test(path.basename(dir))) await fs.promises.chmod(dir, 0o700);
        else log('WARN', 'HookRelay', 'hook socket folder is open to other users', { dir });
      }
    } catch (err) {
      log('ERROR', 'HookRelay', 'refusing to start the hook socket: its folder is not private to this user', { dir, error: String(err) });
      throw err;
    }
  }

  /**
   * Re-creates a deleted socket file (hooks otherwise fail silently). Called at session
   * creation, which beats Claude Code's first hook. Never deletes anything.
   */
  async ensureListening(): Promise<void> {
    if (!this.running) return;
    // Not start(): its EADDRINUSE retry deletes a file that may not be ours.
    const fresh = await relistenIfDeleted(this.pipeName, () => this.createServer(),
      { stillWanted: () => this.running });
    if (!fresh) return;
    if (this.server) this.retiredServers.push(this.server);
    this.server = fresh;
    log('WARN', 'HookRelay', 'hook socket file was missing (something deleted it) — re-created it', { path: this.pipeName });
  }

  private async forceReleasePipe(): Promise<void> {
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(this.pipeName); } catch { /* may not exist */ }
      return;
    }

    // Windows: connect to the pipe and wait for a dead owner's handle to go.
    await new Promise<void>((resolve) => {
      const client = net.createConnection(this.pipeName, () => {
        client.end();
        setTimeout(resolve, 1000);
      });
      client.on('error', () => {
        setTimeout(resolve, 1000);
      });
      client.setTimeout(2000, () => {
        client.destroy();
        setTimeout(resolve, 1000);
      });
    });
  }

  respond(requestId: string, decision: object): boolean {
    this.clearHold(requestId);
    const pending = this.pendingSockets.get(requestId);
    if (!pending || pending.socket.destroyed) {
      this.pendingSockets.delete(requestId);
      return false;
    }
    pending.socket.write(JSON.stringify(forRelay(decision, pending.offered)) + '\n');
    pending.socket.end();
    this.pendingSockets.delete(requestId);
    // Announce the ask is closed, or reconnecting phones replay it as live.
    // On a microtask: respond() can run inside the Request's emit, and later listeners
    // must see the Request before Resolved.
    const sessionId = pending.sessionId;
    queueMicrotask(() => {
      this.emit('hook-event', {
        sessionId,
        type: 'PermissionResolved',
        // WHY: when another of the person's devices answered, the closing event also names it (Destin, watching deck W-12) so the card can say so when opened.
        payload: { _requestId: requestId, ...takeAnswerNote(requestId) },
        timestamp: Date.now(),
      });
    });
    return true;
  }

  /**
   * While true, Claude Code shows a live menu: automated PTY writers must not send bytes
   * (a trailing `\r` picks the highlighted option).
   */
  hasPendingPermission(sessionId: string): boolean {
    for (const pending of this.pendingSockets.values()) {
      if (pending.sessionId === sessionId) return true;
    }
    return false;
  }

  stop(): void {
    // Timers first, so none fires into a closing socket.
    for (const t of this.holdTimers.values()) clearTimeout(t);
    this.holdTimers.clear();

    for (const [, pending] of this.pendingSockets) {
      if (!pending.socket.destroyed) {
        pending.socket.end();
      }
    }
    this.pendingSockets.clear();

    if (this.server) {
      this.server.close();
      this.server = null;
      this.running = false;
    }
    // Shutting down, so the socket file is meant to go — closing these now is safe.
    for (const s of this.retiredServers) s.close();
    this.retiredServers = [];
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(this.pipeName); } catch { /* may already be gone */ }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async simulateEvent(jsonPayload: string): Promise<void> {
    const event = this.parseHookPayload(jsonPayload);
    this.emit('hook-event', event);
  }
}
