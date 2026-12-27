import { canRunClaudeCode } from './claude-box';
import { remoteChats, PHONE_VIEW } from './mesh-remote-chats';
import http from 'http';
import { dropSubscriber } from './artifacts/project-watcher';
import { dropGitSubscriber } from './git/git-watcher';
import { serveThemeFile, themeFilesBase } from './remote-theme-files';
import { RemoteDownloads } from './remote-download';
import { dropDocCommentsSubscriber } from './doc-comments/doc-comments-watcher';
import { staticAssetPolicy } from './remote-static-policy';
import { CompressedAssets } from './remote-asset-compression';
import fs from 'fs';
import path from 'path';
import { sweepOldUploads } from './upload-store';
import { randomUUID } from 'crypto';
import { proxyHttpToVite, proxyUpgradesToVite } from './remote-dev-proxy';
import { describePhoneTimings, describeAnswer } from './remote-timings';
import { localTokenMatches, ownerDesktopServices, type LocalModeOptions } from './remote-local';
import net from 'net';
import { WebSocketServer, WebSocket } from 'ws';
import { EventEmitter } from 'node:events';
import { isAllowedWsOrigin } from './remote-origin';
import { readFirstFrames, TOOK_FRAMES_PROTOCOL } from '../shared/first-frames';
import type { SessionManager } from './session-manager';
import type { createHandoffTransport } from './conversations/handoff-transport';
import type { HookRelay } from './hook-relay';
import type { RemoteConfig } from './remote-config';
import { RemoteConfig as RemoteConfigStatics } from './remote-config';
import { RemoteDeviceStore, type RemoteDeviceView } from './remote-devices';
import type { LocalSkillProvider } from './skill-provider';
import { VITE_DEV_PORT } from '../shared/ports';
import { ANDROID_LOCAL_CAPABILITIES, IOS_LOCAL_CAPABILITIES, PROTOCOL_VERSION, REMOTE_SCREEN_CAPABILITIES } from '../shared/capabilities';
import { hostOs } from './headless/host-bridge';
import type { RemoteNativeRuntime } from './create-runtime';
import { forgetWatchedTargetsFor } from './ipc/doc-comments';
import { findChannel, serveRemoteChannel } from './ipc/channel-table';
import { encodeBinaryFrame } from '../shared/binary-frame';
import { getPagesService } from './pages/pages-service';
import { clientOwnerKey, sendToClient } from './pages/page-owner';
import { getWallRegistry } from './wall/wall-registry';
import { createPhoneDoors, phoneWindows, PHONE_DOOR_COUNT, PHONE_DOOR_OFFSET, type PhoneDoors } from './office/office-phone-door';
import { getOfficeSessions } from './office/office-session-registry';
import { createWallHttpServer, wallPortFor, ANDROID_WALL_PROVEN, type WallHttpServer } from './wall/wall-http-server';
import { buildAppCsp } from '../shared/app-csp';
import { sendToAllWindows } from './window-broadcast';
import { resolveStaticFile } from './remote-static-path';
import { log } from './logger';
import { CLOSE_REPLACED, CLOSE_DEVICE_EXPIRED, DEVICE_EXPIRY_DAYS } from '../shared/remote-close-codes';
import { AuthThrottle, VerificationQueue } from './remote-auth-throttle';
import { failedMessageAnswer } from './remote-failed-answer';
import { VisitorSizes } from './lent-size';

const AUTH_TIMEOUT_MS = 5000;
// What an unsigned-in socket may buffer; the handshake is under 1 KB.
const PRE_AUTH_MAX_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
// Host-wide failures above this SLOW new connections rather than refuse them: a refusal looks
// like a broken feature, and usually locks out the owner.
const HOST_FAILURES_BEFORE_SLOWDOWN = 25;
const HOST_SLOWDOWN_MS = 2_000;
// Total cap on unsigned-in sockets, bounding memory.
const MAX_UNAUTH_SOCKETS = 64;
// Enough to cover a reconnect, not a session. Older than this answers "unknown".
const COMPLETED_RING_PER_DEVICE = 200;
const COMPLETED_RING_MS = 10 * 60_000;
// A half-open socket is invisible without this: the host keeps buffering for a client that
// is gone, and the client waits the full request timeout to learn anything is wrong.
const PING_INTERVAL_MS = 20_000;
/** How long a phone that dropped off keeps its open documents. */
const OFFICE_PHONE_KEPT_MS = 10 * 60_000;
// Unanswered checks before giving up. Not 1: a locked phone or a paused radio is not gone,
// and each reconnect costs a full catch-up.
const MAX_MISSED_PINGS = 3;
// ws.send never blocks, so a LIVE client holding more than this is closed (shown as reconnecting).
const BACKPRESSURE_CLOSE_BYTES = 32 * 1024 * 1024;
const CLOSE_TOO_SLOW = 4009;
// A phone counts only a COMPLETE frame as a sign of life, so a multi-MB answer over a slow link would
// read as a dead computer and loop on reconnect. Sent in pieces of this size, each piece counts.
const PIECE_CHARS = 256 * 1024;
/** The host name a request was addressed to, only if it is a plain name or address (no scheme, path, quote or space): it ends up in a
 *  response header, so anything else is refused rather than escaped. IPv6 literals keep their brackets. */
function hostnameOf(hostHeader: string | undefined): string | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d+)?$/.exec(hostHeader ?? '');
  return m ? m[1] : null;
}

/** Retry interval while Tailscale is installed but not connected. */
const TAILSCALE_RETRY_MS = 20_000;

interface AuthenticatedClient {
  id: string;
  /** The device's own app, signed in with the local token: this backend's owner (remote-local.ts). */
  owner?: boolean;
  ws: WebSocket;
  deviceId: string;
  /** One load of the phone's page: a reload is a new one, a reconnect is not. */
  page?: string;
  ip: string;
  connectedAt: number;
  /** Checks sent since the client last said anything. Reset by any frame, pong or message. */
  missedPings?: number;
  /** Bytes this connection had delivered at the last check. */
  bytesRead?: number;
  /** A ping went unanswered for a whole interval. */
  quiet?: boolean;
  /** When the client last said anything — reported on the drop, so a silent death is visible. */
  lastHeardAt?: number;
  // Project watcher subscriber id; negative so it never collides with a webContents id.
  watchId?: number;
  // Capped in ipc/artifacts.ts.
  watchedRoots?: Set<string>;
  // Separate from watchId: doc-comments-watcher.ts keeps its own refcounts.
  docCommentsWatchId?: number;
  /** The assistant's Browser sees this phone as a window (browserScreen). */
  browserScreen?: { sender: unknown; gone(): void };
  /** Id in the window registry: negative, from the same counter as the watch ids. */
  audienceId?: number;
  /** The hello (session list, topics, status) has been sent on this connection. */
  helloSent?: boolean;
  /** The page refills one conversation on a `session:refill` push, so an expired fill hold need not hang up on it. */
  refillPush?: boolean;
  /** The page puts a large answer back together from `remote:piece` frames (sendAnswer). */
  pieces?: boolean;
  /** Declared at sign-in, never assumed: an older page drops non-JSON frames. */
  binary?: boolean;
}

/** The slice of WindowRegistry a phone connection needs. */
export interface SocketAudience {
  registerSocket(id: number): void;
  unregisterSocket(id: number): void;
  /** Absent (test doubles) means every phone. */
  getSocketWatchers?(sessionId: string): number[];
  /** Watchers plus terminal-only subscribers. */
  getPtyWatchers?(sessionId: string): number[];
}

export interface RemoteStatus {
  state: 'listening' | 'stopped' | 'failed';
  reason?: string;
  port: number;
  clientCount: number; // pushed by emitStatus() on every connect and disconnect
}

/**
 * Which copy of the app a phone is served. A dev window must not serve a stale built copy left on
 * disk, so it serves live code unless run-dev.sh --phone-build.
 * Pinned by tests/remote-access-connections.test.ts.
 */
export function choosePhonePageSource(opts: { serveBuiltPage: boolean; hasBuild: boolean }): 'built' | 'dev-server' {
  return opts.serveBuiltPage && opts.hasBuild ? 'built' : 'dev-server';
}

/** The sign-in handshake. `capabilities` (shared/capabilities.ts) says what the screen may do;
 *  `sessionNaming` is the older flag the UI reads before first paint. */
export function authOkMessage(who: { deviceId: string; secret?: string }, opts: {
  focusSessionId?: string | null; local?: boolean; wall?: boolean; themeFiles?: string | null;
} = {}) {
  const { focusSessionId = null, local = false, wall = false, themeFiles = null } = opts;
  return {
    type: 'auth:ok' as const,
    deviceId: who.deviceId,
    ...(who.secret !== undefined ? { secret: who.secret } : {}),
    platform: 'desktop' as const,
    sessionNaming: true,
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {
      // The phone app's own page gets its phone's set.
      ...(local ? (hostOs() === 'ios' ? IOS_LOCAL_CAPABILITIES : ANDROID_LOCAL_CAPABILITIES) : REMOTE_SCREEN_CAPABILITIES),
      // An iPhone has Claude Code only if its iOS can run the box (claude-box.ts).
      ...(local && hostOs() === 'ios' ? { claudeCode: canRunClaudeCode() } : {}),
      // A paired screen changes files as the computer does; private files stay refused (phone-read-deny.ts).
      ...(local ? {} : { projectWrites: true, contentSearch: true, pickHostFiles: true, git: true, assistantBrowser: true }),
      sessionRecord: true,
      nativeSessions: process.env.YOUCODED_NATIVE !== '0',
      // Set by the host, not the transport.
      chatgptAccount: process.env.YOUCODED_CHATGPT !== '0',
      // A phone's browser reaches the COMPUTER's files through YouCoded's own chooser; the Android app's own backend does not yet (card #203).
      pageFiles: !local,
      // WHY: true only when this host's second-port wall listener is really running and the page it serves can frame it (built copy). The screen may still turn it off (remote-wall.ts) when it was not served by this host.
      wall,
    },
    // A phone with no place of its own opens the computer's session.
    focus: { sessionId: focusSessionId },
    // Where a paired screen loads theme pictures (remote-theme-files.ts). The page turns its pictures on when it reads this; an
    // older phone app would look for them among its own themes.
    ...(themeFiles !== null ? { themeFiles } : {}),
    // Requests sent right behind the sign-in are held and answered after it.
    pipelined: true,
    // A page asks for binary file reads only when it sees this (older computers never say it).
    binaryFrames: true,
  };
}

export class RemoteServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  // True once listening; a second start() would double-subscribe and listen twice.
  private running = false;
  private uploadCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private clients = new Set<AuthenticatedClient>();
  /** The second-port wall listener: exists only while the main listener does. */
  private wallServer: WallHttpServer | null = null;
  /** True when the page this server hands out is a built copy (its policy can be sent as a header naming the wall). */
  private pageIsBuilt = false;
  /** Settles when the wall listener has bound or failed (never rejects). */
  /** Read by tests/wall/wall-http-server.test.ts. */
  wallReady: Promise<unknown> = Promise.resolve();
  /** Which port the wall listens on, given the main one. A test seam (a test's main port is ephemeral, so +1000 may be taken or out of range). */
  private wallPortChooser: (mainPort: number) => number = wallPortFor;
  private lastUsedRefreshAt = Date.now();
  private unauthSockets = 0;
  private lastClientActivityMs = 0; // see getLastClientActivityMs()
  private devices: RemoteDeviceStore;
  private assets = new CompressedAssets();
  /** Messages a socket's opening request carried (handleProtocols), handed to its sign-in once the connection exists. */
  private firstFrames = new WeakMap<http.IncomingMessage, string[]>();
  // So a polled unbridged channel logs once.
  private warnedChannels = new Set<string>();
  // Host-wide failure count, for the slowdown.
  private hostFailures = { count: 0, resetAt: 0 };
  // See remote-auth-throttle.ts.
  private authThrottle = new AuthThrottle();
  private verifyQueue = new VerificationQueue();
  private statusListeners = new Set<(status: RemoteStatus) => void>();
  /** Finished request ids per device, so a client that lost a reply can ask. In memory only:
   *  after a restart the answer is "unknown". */
  private completedRequests = new Map<string, { id: string; at: number }[]>();
  private lastStartError: string | null = null;
  private tailscaleWait: ReturnType<typeof setTimeout> | null = null;
  /** The tailnet address. Null = start() refuses; never fall back to every interface. */
  private bindAddress: string | null = null;
  private lastTopics = new Map<string, string>();
  // Sent in sendHello(), so a phone connecting between polls has a filled status bar.
  private lastStatusData: Record<string, any> | null = null;
  // The desktop door's runtime. An accessor because this server is built before the runtime;
  // null gives each channel its no-runtime fallback.
  private getNativeRuntime: () => RemoteNativeRuntime | null = () => null;
  private get nativeRuntime(): RemoteNativeRuntime | null { return this.getNativeRuntime(); }
  constructor(
    private sessionManager: SessionManager,
    // Unused (main.ts publishes hook events); kept for callers' argument order.
    _hookRelay: HookRelay,
    private config: RemoteConfig,
    // Unused; kept for callers' argument order.
    _skillProvider?: LocalSkillProvider,
    opts?: {
      getFocusSessionId?: () => string | null;
      /** See choosePhonePageSource. Default true. */
      serveBuiltPage?: boolean;
      /** Read on every request (see the `nativeRuntime` field). */
      getNativeRuntime?: () => RemoteNativeRuntime | null;
      /** A phone's change must reach this computer's windows too. Default: every window. */
      broadcastToWindows?: (channel: string, payload: unknown) => void;
      /** Phones join the same registry as windows. */
      audience?: SocketAudience;
      /** The phone app's own backend: see remote-local.ts. */
      local?: LocalModeOptions;
    },
  ) {
    this.visitors = new VisitorSizes(sessionManager, () => this.hasOwnWindow?.() ?? false);
    sessionManager.on?.('own-resize', (id: string) => this.visitors.ownResize(id));
    this.local = opts?.local ?? null;
    this.audience = opts?.audience ?? null;
    this.devices = new RemoteDeviceStore();
    this.devices.expireStale(); // 90 days unused = signed out; checked here at startup and again on every connect
    this.getFocusSessionId = opts?.getFocusSessionId ?? (() => null);
    this.serveBuiltPage = opts?.serveBuiltPage ?? true;
    if (opts?.getNativeRuntime) this.getNativeRuntime = opts.getNativeRuntime;
    this.broadcastToWindows = opts?.broadcastToWindows ?? sendToAllWindows;
  }
  private broadcastToWindows: (channel: string, payload: unknown) => void;
  private local: LocalModeOptions | null = null;
  private audience: SocketAudience | null;
  private serveBuiltPage: boolean;
  private handoffRoute?: ReturnType<typeof createHandoffTransport>;
  /** A connection may never supply another owner's identity. */
  setHandoffRoute(route: ReturnType<typeof createHandoffTransport>): void { this.handoffRoute = route; }

  /** One line per connection event. A short device id only: never a secret, address or name. */
  private logDevice(client: { deviceId: string; owner?: boolean }, event: string): void {
    console.log(`[remote-server] ${new Date().toISOString()} device ${client.deviceId.slice(0, 8)}: ${event}`);
    // Also desktop.log: console.log never reaches a built app's log file.
    log('INFO', 'Remote', event, { device: client.deviceId.slice(0, 8), ...(client.owner ? { local: true } : {}) });
  }
  // The session the desktop is showing. It may name one just destroyed; the phone falls back.
  private getFocusSessionId: () => string | null;

  isRunning(): boolean {
    return this.running;
  }

  /** What the listener is actually doing, not what the settings say. */
  getStatus(): RemoteStatus {
    if (this.running) return { state: 'listening', port: this.config.port, clientCount: this.clients.size };
    if (this.lastStartError) return { state: 'failed', reason: this.lastStartError, port: this.config.port, clientCount: this.clients.size };
    return { state: 'stopped', port: this.config.port, clientCount: this.clients.size };
  }

  onStatusChange(listener: (status: RemoteStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const l of this.statusListeners) l(status);
  }

  /** A start in progress: every other caller joins it (start). */
  private starting: Promise<void> | null = null;

  /** One start at a time: the retry, wake and settings switch can overlap, and `running` is set
   *  only once bound. */
  start(): Promise<void> {
    this.starting ??= this.startOnce().finally(() => { this.starting = null; });
    return this.starting;
  }

  /**
   * Local mode only: reopen the door if it is dead. True when it had to. iOS can take a suspended
   * app's listening sockets while `running` stays true, so knock on our own port.
   */
  async reviveLocalListener(opts: { force?: boolean; why?: string } = {}): Promise<boolean> {
    if (!this.local || !this.running) return false;
    const port = this.local.port;
    // `force` skips the knock (it may answer when the app's own fails), unless a page was heard
    // from in the last 30 s: that proves the door works.
    const livePage = Array.from(this.clients).some((c) => Date.now() - (c.lastHeardAt ?? c.connectedAt) < 30_000);
    if (opts.force && !livePage) {
      console.log(`[RemoteServer] reopening the local door without checking it (${opts.why ?? 'asked to'})`);
      this.stop();
      await this.start();
      return true;
    }
    const answers = await new Promise<boolean>((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port });
      const done = (ok: boolean) => { probe.destroy(); resolve(ok); };
      probe.setTimeout(1500, () => done(false));
      probe.once('connect', () => done(true));
      probe.once('error', () => done(false));
    });
    // Logged either way, so a phone's log shows the check ran.
    if (answers) { console.log(`[RemoteServer] the local door answers (${opts.why ?? 'checked'})`); return false; }
    console.log('[RemoteServer] the local door stopped answering (the app was suspended); reopening it');
    this.stop();
    await this.start();
    return true;
  }

  private async startOnce(): Promise<void> {
    if (this.local) {
      if (this.running) return;
      this.bindAddress = '127.0.0.1'; this.serveBuiltPage = true; // loopback; a phone has no dev server
      return this.listen(this.local.port, undefined); // the app's page connects with no path
    }
    if (!this.config.enabled) {
      console.log('[RemoteServer] Disabled in config, not starting');
      return;
    }
    if (this.running) return;

    // No Tailscale, no remote access: refuse rather than listen on every interface.
    const ts = await RemoteConfigStatics.detectTailscale(this.config.port);
    if (!ts.connected || !ts.ip) {
      this.bindAddress = null;
      this.lastStartError = ts.installed
        ? 'Tailscale is installed but not connected, so there is no private address to listen on.'
        : 'Tailscale is not installed, so there is no private address to listen on.';
      this.emitStatus();
      // At login Tailscale is often not connected yet, so retry. Not installed: setup starts us.
      if (ts.installed) this.waitForTailscale();
      throw new Error(this.lastStartError);
    }
    this.clearTailscaleWait();
    this.bindAddress = ts.ip;
    // A port busy for a moment, or an address not ready yet, gets the same next look.
    return this.listen(this.config.port, '/ws').catch((err) => { this.waitForTailscale(); throw err; });
  }

  private listen(port: number, wsPath: string | undefined): Promise<void> {
    // Only what this server relays itself; other session pushes come through publish.ts.
    this.sessionManager.on('pty-output', this.onPtyOutput);
    this.sessionManager.on('session-exit', this.onSessionExit);
    this.sessionManager.on('session-created', this.onSessionCreated);

    const staticDir = path.join(__dirname, '..', 'renderer');
    // Never a literal port: VITE_DEV_PORT honours YOUCODED_PORT_OFFSET.
    const viteDevUrl = process.env.VITE_DEV_SERVER_URL || `http://127.0.0.1:${VITE_DEV_PORT}`;
    const builtIndex = path.join(staticDir, 'index.html');
    const hasStaticBuild = choosePhonePageSource({ serveBuiltPage: this.serveBuiltPage, hasBuild: fs.existsSync(builtIndex) }) === 'built';
    this.pageIsBuilt = hasStaticBuild;
    // Log which copy and its age, so a stale one shows.
    if (hasStaticBuild) {
      console.log(`[RemoteServer] phone page: built copy from ${fs.statSync(builtIndex).mtime.toISOString()} (${staticDir})`);
    } else if (this.local && hostOs() === 'ios') {
      // The iPhone app serves its page itself; this door only carries messages.
      console.log('[RemoteServer] phone page: served by the app itself, not by this door');
    } else {
      console.log(`[RemoteServer] phone page: live code from the dev server (${viteDevUrl})`);
    }

    this.httpServer = http.createServer((req, res) => {
      // So the sign-in screen knows before drawing that no password is set. Discloses only
      // what the sign-in refusal already says; keep it that way.
      if ((req.url || '').split('?')[0] === '/remote-state') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ needsSetup: !this.config.passwordHash }));
        return;
      }
      // Download links first: the SPA fallback would answer an expired one with index.html.
      // The token in the path is the authorization (remote-download.ts).
      if (this.downloads.handleHttpRequest(req, res)) return;
      if (serveThemeFile(req, res, (token) => this.devices.isThemeToken(token))) return;
      if (hasStaticBuild) {
        this.handleHttpRequest(req, res, staticDir);
      } else {
        proxyHttpToVite(req, res, viteDevUrl);
      }
    });

    // verifyClient rejects cross-origin upgrades (remote-origin.ts).
    this.wss = new WebSocketServer({
      server: this.httpServer,
      path: wsPath,
      maxPayload: 52428800,
      // Level 1 shrinks text 3–4× cheaply, off the main thread. No context kept between messages
      // (saves memory per phone). Off on loopback, where it would cost CPU for nothing.
      perMessageDeflate: this.local ? false : {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
      },
      // First messages can ride in the opening request (shared/first-frames.ts).
      handleProtocols: (offered, req) => this.pickProtocol(offered, req),
      verifyClient: (info, cb) => {
        if (isAllowedWsOrigin(info.origin, info.req.headers.host)) {
          cb(true);
          return;
        }
        // Logged so a wrong refusal is visible.
        console.warn('[remote-server] refused WS upgrade: origin', JSON.stringify(info.origin || null),
          'host', JSON.stringify(info.req.headers.host || null));
        cb(false, 403, 'Forbidden origin');
      },
    });
    // ws re-emits the HTTP server's errors here. With no listener a failed listen is thrown uncaught, before
    // start()'s own handler runs; a later error has only this line to show for it.
    this.wss.on('error', (err) => console.warn('[remote-server] server error:', err.message));
    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));

    // Dev mode: proxy WebSocket upgrades (non-/ws) to Vite for HMR. Never in local mode, where every path is ours.
    if (!hasStaticBuild && !this.local) proxyUpgradesToVite(this.httpServer, viteDevUrl);

    // Sweep old uploads now too: an app restarted more than hourly never reaches the timer.
    void sweepOldUploads();
    this.uploadCleanupTimer = setInterval(() => { void sweepOldUploads(); }, 3600_000);

    // Must settle on listen errors (the Settings switch awaits it), with the real OS error.
    return new Promise<void>((resolve, reject) => {
      const server = this.httpServer!;
      let settled = false;
      const onError = (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        // Roll back so a retry starts clean; `true` avoids announcing 'stopped' first.
        this.stop(true);
        this.lastStartError = err.message;
        this.emitStatus();
        reject(err);
      };
      server.once('error', onError);
      // The Tailscale address ONLY (refuses the home-wifi address; needs no Tailscale config).
      server.listen(port, this.bindAddress ?? undefined, () => {
        if (settled) return;
        settled = true;
        server.removeListener('error', onError);
        this.running = true;
        this.lastStartError = null;
        // WHY after the main bind, on the same address: the wall listener never exists without the main one and binds
        // exactly as privately. A failure only turns the wall off.
        this.startWall((typeof server.address === 'function' ? (server.address() as { port: number } | null)?.port : undefined) ?? port);
        console.log(`[RemoteServer] Listening on ${this.bindAddress ?? '*'}:${port}`);
        // Delayed so launch is not slowed.
        if (hasStaticBuild && !this.local) setTimeout(() => { void this.assets.warm(staticDir); }, 30_000).unref?.();
        this.emitStatus();
        resolve();
      });
    });
  }

  /** Starts the wall listener beside the main one. Not awaited by callers: a phone that signed in a moment earlier is told by a `wall:state` announcement. */
  private startWall(mainPort: number): void {
    if (this.local && !ANDROID_WALL_PROVEN) return; // see ANDROID_WALL_PROVEN: no listener at all until the phone transport is proven on a device
    const wall = createWallHttpServer(getWallRegistry());
    this.wallServer = wall;
    // WHY kept: a test (and anything that must know the answer) waits on this instead of guessing a time.
    this.wallReady = wall.start({ bindAddress: this.bindAddress ?? '127.0.0.1', port: this.wallPortChooser(mainPort) }).then(
      (p) => {
        console.log(`[RemoteServer] wall listening on ${this.bindAddress ?? '127.0.0.1'}:${p}`);
        // WHY: a phone that signed in before the listener bound was told wall:false for its whole connection.
        this.broadcast({ type: 'wall:state', payload: { wall: this.wallAdvertised() } });
      },
      (err) => { if (this.wallServer === wall) this.wallServer = null; console.warn('[RemoteServer] wall listener not started:', err?.message ?? err); },
    );
  }

  /** Whether this host tells screens the wall works: the listener is up, and (for a phone's browser) the page it serves was built, so its policy can name the wall. */
  private wallAdvertised(): boolean {
    return this.wallServer?.port() != null && (!!this.local || this.pageIsBuilt);
  }

  /** Replayed to new connections. */
  setLastTopic(desktopId: string, name: string): void {
    this.lastTopics.set(desktopId, name);
  }

  broadcastStatusData(data: Record<string, any>): void {
    this.lastStatusData = data;
    this.broadcast({ type: 'status:data', payload: data });
  }

  /** Try start() again in a while, once: each failed attempt schedules the next. */
  private waitForTailscale(): void {
    if (this.tailscaleWait) return;
    this.tailscaleWait = setTimeout(() => {
      this.tailscaleWait = null;
      if (this.config.enabled && !this.running) this.start().catch(() => { /* scheduled the next look itself */ });
    }, TAILSCALE_RETRY_MS);
    this.tailscaleWait.unref?.();
  }

  private clearTailscaleWait(): void {
    if (this.tailscaleWait) { clearTimeout(this.tailscaleWait); this.tailscaleWait = null; }
  }

  /** On wake, look for Tailscale now. */
  startAfterWake(): void {
    if (this.local || !this.config.enabled || this.running) return;
    this.clearTailscaleWait();
    this.start().catch(() => { /* start() reported it and scheduled the next look */ });
  }

  /** Quit calls this so a just-made pair or unpair reaches disk. */
  flushPairedDevices(): Promise<void> { return this.devices.flush(); }

  /** @param forRollback unwinding a failed start; otherwise the user switched it off. */
  stop(forRollback = false): void {
    this.clearTailscaleWait();
    this.running = false;
    if (this.uploadCleanupTimer) {
      clearInterval(this.uploadCleanupTimer);
      this.uploadCleanupTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.lastTopics.clear();
    this.lastStatusData = null;
    this.sessionManager.off('pty-output', this.onPtyOutput);
    this.sessionManager.off('session-exit', this.onSessionExit);
    this.sessionManager.off('session-created', this.onSessionCreated);

    // Shutdown skips removeClient, so mark connected devices used or a restart could expire them.
    this.devices.touchAll(Array.from(this.clients, (c) => c.deviceId));
    for (const client of this.clients) {
      // `clients` is cleared without removeClient, so do its cleanup here.
      this.handoffRoute?.cancelOwner(`remote:${client.id}`);
      getPagesService()?.closeOwner(clientOwnerKey(client.id));
      getWallRegistry().closeOwner(clientOwnerKey(client.id));
      client.ws.close(1001, 'Server shutting down');
      this.leaveAudience(client);
      client.browserScreen?.gone();
    }
    this.visitors.stop();
    this.clients.clear();
    this.wallServer?.stop(); this.wallServer = null;
    for (const id of [...this.officePhones.keys()]) this.endOffice(id);
    this.doors?.stop(); this.doors = null;
    if (this.wss) { this.wss.close(); this.wss = null; }
    if (this.httpServer) { this.httpServer.close(); this.httpServer = null; }
    if (forRollback) return;
    // A user's stop clears the last failure.
    this.lastStartError = null;
    this.emitStatus();
  }

  /** Every device loses access — what a password change means. */
  invalidateTokens(): void {
    this.devices.revokeAll();
    this.downloads.revokeAll();
    for (const client of [...this.clients]) {
      client.ws.close(4001, 'Password changed');
      this.removeClient(client);
    }
    for (const id of [...this.officePhones.keys()]) this.endOffice(id);
  }

  getClientCount(): number {
    return this.clients.size;
  }

  /** Epoch ms of the last signed-in client message (0 = never), so a remote user is not marked
   *  away by the idle poller. */
  getLastClientActivityMs(): number {
    return this.lastClientActivityMs;
  }

  /** Every paired device, until unpaired. */
  getDeviceList(): RemoteDeviceView[] {
    const online = new Set<string>();
    for (const c of this.clients) online.add(c.deviceId);
    this.devices.expireStale(Date.now(), online); // a connected device is never stale
    return this.devices.list(online);
  }

  renameDevice(deviceId: string, name: string): boolean {
    return this.devices.rename(deviceId, name);
  }

  /** Unpair, then hang up: the record, not the socket, keeps a device out. */
  unpairDevice(deviceId: string): boolean {
    // First: an expired device only needs its row cleared.
    if (this.devices.dismissExpired(deviceId)) return true;
    const revoked = this.devices.revoke(deviceId);
    if (!revoked) return false;
    this.downloads.revokeDevice(deviceId);
    for (const client of this.clients) {
      if (client.deviceId === deviceId) {
        client.ws.close(4003, 'Device unpaired');
        this.removeClient(client);
      }
    }
    this.endOffice(deviceId);
    return true;
  }

  /** Keyed by device, not socket, so a phone that slept keeps its open document for ten minutes. */
  private officePhones = new Map<string, { sender: any; events: EventEmitter; page?: string; timer?: ReturnType<typeof setTimeout> }>();
  private officeSender({ deviceId, page }: AuthenticatedClient): any {
    let held = this.officePhones.get(deviceId);
    if (!held) {
      const events = new EventEmitter();
      const live = () => [...this.clients].find((c) => c.deviceId === deviceId && c.ws.readyState === WebSocket.OPEN);
      const sender = {
        id: this.nextWatchId--, single: true,
        endIfAway: () => { if (live()) return false; this.endOffice(deviceId); return true; },
        isDestroyed: () => this.officePhones.get(deviceId)?.sender !== sender,
        send: (type: string, payload: unknown) => { live()?.ws.send(JSON.stringify({ type, payload })); },
        once: (e: string, f: () => void) => events.once(e, f), on: (e: string, f: (...a: any[]) => void) => events.on(e, f),
      };
      held = { sender, events, page };
      this.officePhones.set(deviceId, held);
      phoneWindows.set(sender.id, sender);
    }
    this.restOffice(deviceId); // a request can outlive its connection
    return held.sender;
  }

  /** Starts the ten minutes when the phone is away, ends them when it is back. */
  private restOffice(deviceId: string): void {
    const held = this.officePhones.get(deviceId);
    if (!held) return;
    if ([...this.clients].some((c) => c.deviceId === deviceId)) { clearTimeout(held.timer); held.timer = undefined; return; }
    held.timer ??= setTimeout(() => this.endOffice(deviceId), OFFICE_PHONE_KEPT_MS);
    held.timer.unref?.();
  }

  private doors: PhoneDoors | null = null;
  private phoneDoors(): PhoneDoors {
    this.doors ??= createPhoneDoors({ bind: this.bindAddress ?? undefined, firstPort: this.config.port + PHONE_DOOR_OFFSET, live: (t) => !!getOfficeSessions()?.get(t) });
    return this.doors;
  }

  /** The phone's Office window closes: main saves what it holds, and nothing answers its editor again. */
  private endOffice(deviceId: string): void {
    const held = this.officePhones.get(deviceId);
    if (!held) return;
    clearTimeout(held.timer);
    this.officePhones.delete(deviceId);
    phoneWindows.delete(held.sender.id);
    this.doors?.dropDevice(deviceId);
    held.events.emit('destroyed');
  }

  private browserScreen(client: AuthenticatedClient): any {
    if (client.browserScreen) return client.browserScreen.sender;
    const events = new EventEmitter();
    const open = () => client.ws.readyState === WebSocket.OPEN;
    const sender = {
      id: this.nextWatchId--, isDestroyed: () => !open(),
      send: (type: string, payload: unknown) => { if (open()) client.ws.send(JSON.stringify({ type, payload })); },
      once: (e: string, f: () => void) => events.once(e, f),
    };
    client.browserScreen = { sender, gone: () => events.emit('destroyed') };
    return sender;
  }

  /** Every path that forgets a client goes through here. */
  private removeClient(client: AuthenticatedClient): void {
    if (!this.clients.delete(client)) return;
    this.restOffice(client.deviceId);
    client.browserScreen?.gone();
    this.devices.touch(client.deviceId); // time connected counts as use
    this.leaveAudience(client);
    this.visitors.left(client.id, 'gone');
    this.handoffRoute?.cancelOwner(`remote:${client.id}`);
    getWallRegistry().closeOwner(clientOwnerKey(client.id)); // WHY: a phone's walled documents die with its connection
    getPagesService()?.closeOwner(clientOwnerKey(client.id)); // else its page sockets count against its reconnect for 60 s
    if (this.clients.size === 0 && this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.emitStatus();
  }

  // --- Event handlers ---

  private onPtyOutput = (sessionId: string, data: string, noted?: { epoch: string; offset: number } | null) => {
    // The core records each chunk and passes its epoch/offset so session:open can resume;
    // a chunk without a position is noted here.
    const at = noted ?? this.getNativeRuntime()?.records.notePty(sessionId, data);
    if (!at) return; // late chunk of a closed session
    // Only to phones watching: terminal output is the heaviest stream.
    this.broadcast({ type: 'pty:output', payload: { sessionId, data, epoch: at.epoch, offset: at.offset } }, (this.audience?.getPtyWatchers ?? this.audience?.getSocketWatchers)?.call(this.audience, sessionId));
  };

  private onSessionCreated = (info: any) => {
    this.broadcast({ type: 'session:created', payload: info });
  };

  /** What a phone needs to resume a crashed chat. Told before this server hears the exit (main.ts starts it after
   *  the IPC layer subscribes), because the ids are dropped with the session. */
  private readonly crashResume = new Map<string, unknown>();
  noteCrashResume(sessionId: string, resume: unknown): void { this.crashResume.set(sessionId, resume); }

  /** A chat that had already ended was closed on one screen: the others drop it too. */
  announceClosed(sessionId: string): void { this.onSessionExit(sessionId, 0); }

  /** Set by ipc-handlers.ts: the chat id of a session that is ending BECAUSE its chat moved away ('' = not named). */
  handOverOf?: (sessionId: string) => string | undefined;
  /** Set by ipc-handlers.ts: the chat's name, when it is not the session's id (words left in its box are kept under it). */
  chatNameOf?: (sessionId: string) => string | undefined;
  /** Set by ipc-handlers.ts: is there a window on this computer? Unset = no, so a visitor's size stays. */
  hasOwnWindow?: () => boolean;
  private readonly visitors: VisitorSizes;

  /** A watched chat's news for every phone, held for one that is still being filled with it (like publish). */
  sendToPhoneViews(messages: Array<{ type: string; payload: unknown }>, args: unknown[], fills: { hold(key: string, sessionId: string, deliver: () => void): boolean }): void {
    const first = args[0] as { sessionId?: unknown } | string | undefined;
    const sessionId = typeof first === 'string' ? first : typeof first?.sessionId === 'string' ? first.sessionId : '';
    for (const m of messages) this.broadcast(m, undefined, sessionId ? (audienceId, deliver) => fills.hold(`s${audienceId}`, sessionId, deliver) : undefined);
  }

  private onSessionExit = (sessionId: string, exitCode: number = 0) => {
    this.lastTopics.delete(sessionId);
    this.visitors.forget(sessionId);
    const resume = this.crashResume.get(sessionId);
    this.crashResume.delete(sessionId);
    // WHY nothing for a chat that moved away: the phone keeps its tab, and ipc-handlers.ts sends it session:replaced.
    if (this.handOverOf?.(sessionId) !== undefined) return;
    const chat = this.chatNameOf?.(sessionId);
    this.broadcast({ type: 'session:destroyed', payload: { sessionId, exitCode, focus: { sessionId: this.getFocusSessionId() }, ...(resume ? { resume } : {}), ...(chat ? { chat } : {}) } });
  };

  // --- HTTP static file serving ---

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, staticDir: string): void {
    const url = req.url || '/';
    let filePath: string;

    if (url === '/' || url === '/index.html') {
      filePath = path.join(staticDir, 'index.html');
    } else {
      // Decodes safely and confines the result to staticDir.
      const resolved = resolveStaticFile(url, staticDir);
      if (resolved === null) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      filePath = resolved;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        // A gone script (the computer updated) must fail as one, not arrive as the page with a 200.
        if (path.relative(staticDir, filePath).startsWith(`assets${path.sep}`)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        // SPA fallback.
        fs.readFile(path.join(staticDir, 'index.html'), (err2, html) => {
          if (err2) {
            res.writeHead(404);
            res.end('Not found');
          } else {
            this.sendStatic(req, res, '/index.html', '.html', html);
          }
        });
        return;
      }

      // Cache by the real file, not the raw URL: query strings and encodings must not count as
      // new files.
      const assetKey = '/' + path.relative(staticDir, filePath).split(path.sep).join('/');
      this.sendStatic(req, res, assetKey, path.extname(filePath).toLowerCase(), data);
    });
  }

  /** Negotiated compression and cache headers: they dominate a first connect over a phone link. */
  private sendStatic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string,
    ext: string,
    data: Buffer,
  ): void {
    // WHY: the page's policy reaches a phone's browser as an HTTP HEADER that names the wall's address, because the
    // <meta> copy cannot (and would refuse the second port). The meta is removed from this response so the two cannot disagree.
    const extra: Record<string, string> = {};
    const wallPort = this.wallServer?.port();
    if (urlPath === '/index.html' && wallPort && !this.local) {
      const host = hostnameOf(req.headers.host);
      if (host) {
        data = Buffer.from(data.toString('utf8').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i, ''));
        const officeOrigins = Array.from({ length: PHONE_DOOR_COUNT }, (_, i) => `http://${host}:${this.config.port + PHONE_DOOR_OFFSET + i}`);
        extra['Content-Security-Policy'] = buildAppCsp({ wallOrigin: `http://${host}:${wallPort}`, officeOrigins });
        // Task 21: the stricter policy, report-only (the browser's console lists what it would refuse; nothing is blocked by it).
        extra['Content-Security-Policy-Report-Only'] = buildAppCsp({ wallOrigin: `http://${host}:${wallPort}`, officeOrigins, candidate: true });
      }
    }
    const policy = staticAssetPolicy(urlPath, ext, req.headers['accept-encoding'] as string, data.length);

    const headers: Record<string, string> = {
      ...extra,
      'Content-Type': policy.contentType,
      'Cache-Control': policy.cacheControl,
      // Or a cache replays gzip to a client that did not ask.
      Vary: 'Accept-Encoding',
    };

    if (!policy.encoding) {
      res.writeHead(200, headers);
      res.end(data);
      return;
    }

    const body = this.assets.get(urlPath, policy.encoding, data);
    headers['Content-Encoding'] = policy.encoding;
    res.writeHead(200, headers);
    res.end(body);
  }

  // --- WebSocket connection handling ---

  /** Takes the opening request's messages; otherwise answers the first offer, as ws would. */
  private pickProtocol(offered: Set<string>, req: http.IncomingMessage): string | false {
    const frames = this.local ? null : readFirstFrames(offered);
    if (frames) { this.firstFrames.set(req, frames); return TOOK_FRAMES_PROTOCOL; }
    return offered.values().next().value ?? false;
  }

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const ip = req.socket.remoteAddress || '';

    // releaseUnauth() runs exactly once: on sign-in, or on close.
    if (this.unauthSockets >= MAX_UNAUTH_SOCKETS) {
      ws.close(4009, 'Too many pending connections');
      return;
    }
    // Also per source, so one address cannot fill the pool. Local mode is the app itself.
    if (!this.local && !this.authThrottle.acquireUnauth(ip)) {
      ws.close(4009, 'Too many pending connections');
      return;
    }
    this.unauthSockets++;
    let releasedUnauth = false;
    const releaseUnauth = () => { if (!releasedUnauth) { releasedUnauth = true; this.unauthSockets--; if (!this.local) this.authThrottle.releaseUnauth(ip); } };
    ws.once('close', releaseUnauth);
    // A malformed frame emits 'error'; unhandled it crashes the app. ws closes the socket itself.
    ws.on('error', () => { /* intentionally empty: see WHY above */ });
    // ONE auth attempt per connection: the handler detaches on the first message.
    const slowStart = this.shouldSlowConnection() ? HOST_SLOWDOWN_MS : 0;

    // Every device needs the password; nothing is trusted for its address.

    // Byte budget until sign-in (maxPayload is large, for uploads). The `?.` on .on/.off is for
    // tests that pass a bare socket stub.
    let preAuthBytes = 0;
    const budgetGuard = (chunk: Buffer) => {
      preAuthBytes += chunk.length;
      if (preAuthBytes > PRE_AUTH_MAX_BYTES) {
        clearTimeout(timeout);
        detachBudget();
        ws.close(4009, 'Pre-auth payload too large');
      }
    };
    const detachBudget = () => { req.socket.off?.('data', budgetGuard); };

    const timeout = setTimeout(() => {
      detachBudget();
      ws.close(4000, 'Auth timeout');
    }, AUTH_TIMEOUT_MS);
    req.socket.on?.('data', budgetGuard);

    const authHandler = async (raw: Buffer | string) => {
      clearTimeout(timeout);
      detachBudget();
      // Detach and hold BEFORE the slowdown wait, or a pipelined request reads as a second sign-in.
      ws.off('message', authHandler);
      // Requests sent behind the sign-in (`pipelined`) wait here, bounded; a failed sign-in drops them.
      const early: Array<Buffer | string> = [];
      let earlyBytes = 0;
      const holdEarly = (r: Buffer | string) => {
        earlyBytes += r.length;
        if (early.length >= 16 || earlyBytes > PRE_AUTH_MAX_BYTES) { ws.close(4009, 'Too much before sign-in'); return; }
        early.push(r);
      };
      ws.on('message', holdEarly);
      const replayEarly = () => { ws.off('message', holdEarly); for (const r of early) ws.emit('message', r); };
      if (slowStart) await new Promise(r => setTimeout(r, slowStart));
      // Hung up during the wait: would leave a ghost client.
      if (ws.readyState !== WebSocket.OPEN) return;

      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== 'auth') {
          ws.send(JSON.stringify({ type: 'auth:failed', reason: 'expected-auth' }));
          ws.close(4000, 'Expected auth');
          return;
        }

        // Local mode: only this run's token signs in (remote-local.ts).
        if (this.local) {
          if (!localTokenMatches(msg.token, this.local.token)) { ws.send(JSON.stringify({ type: 'auth:failed', reason: 'invalid-credentials' })); ws.close(4001, 'Auth failed'); return; }
          releaseUnauth();
          this.addClient(ws, 'local', ip, { sendsReady: msg.readyHandshake === true, owner: true, refillPush: msg.refillPush === true, pieces: msg.pieces === true, binary: msg.binary === true });
          ws.send(JSON.stringify(authOkMessage({ deviceId: 'local' }, { focusSessionId: this.getFocusSessionId(), local: true, wall: this.wallAdvertised() }))); replayEarly(); return;
        }

        if (!this.config.passwordHash) {
          ws.send(JSON.stringify({ type: 'auth:failed', reason: 'no-password-configured' }));
          ws.close(4000, 'No password configured');
          return;
        }

        // Credential first, then password. Terminal reasons tell the client to stop retrying.
        if (msg.deviceId) {
          const result = this.devices.authenticate(msg.deviceId, msg.secret);
          if (result.ok) {
            this.clearFailedAttempts();
            releaseUnauth();
            this.config.markPaired();
            this.addClient(ws, result.device.id, ip, { page: typeof msg.page === 'string' ? msg.page.slice(0, 64) : undefined, sendsReady: msg.readyHandshake === true, refillPush: msg.refillPush === true, pieces: msg.pieces === true, binary: msg.binary === true });
            ws.send(JSON.stringify(authOkMessage({ deviceId: result.device.id }, { focusSessionId: this.getFocusSessionId(), wall: this.wallAdvertised(), themeFiles: this.themeFilesFor(result.device.id) })));
            replayEarly();
            return;
          }
          if (result.reason !== 'bad-secret') {
            // Not a failed guess: many retired credentials at once must not lock anyone out.
            ws.send(JSON.stringify({ type: 'auth:failed', reason: result.reason }));
            ws.close(result.reason === 'revoked' ? 4003 : result.reason === 'expired' ? CLOSE_DEVICE_EXPIRED : 4004,
              result.reason === 'revoked' ? 'Device unpaired' : result.reason === 'expired' ? `Signed out after ${DEVICE_EXPIRY_DAYS} days unused` : 'Credential retired');
            return;
          }
        }

        // After the saved-key check: a lockout stops only password guessing.
        const waitMs = this.authThrottle.retryAfterMs(ip);
        if (msg.password && waitMs > 0) {
          ws.send(JSON.stringify({ type: 'auth:failed', reason: 'too-many-attempts', retryAfterMs: waitMs }));
          ws.close(4001, 'Too many attempts');
          return;
        }
        const verdict = msg.password && typeof msg.password === 'string'
          ? await this.verifyQueue.run(() => this.config.verifyPassword(msg.password))
          : false;
        // Hung up during the check: pairing now would leave an undeliverable row and a client
        // that is never removed.
        if (ws.readyState !== WebSocket.OPEN) return;
        if (verdict === 'busy') {
          ws.send(JSON.stringify({ type: 'auth:failed', reason: 'too-many-attempts', busy: true, retryAfterMs: 30_000 }));
          ws.close(4001, 'Busy');
          return;
        }
        if (verdict) {
          this.authThrottle.recordSuccess(ip);
          this.clearFailedAttempts();
          // A device that lost its key names its old row and the password proves it may have it
          // back. Never match by name; an unpaired row becomes a new pairing.
          const paired = this.devices.pairAgain(msg.previousDeviceId) ?? this.devices.pair(msg.deviceName);
          releaseUnauth();
          this.config.markPaired();
          this.addClient(ws, paired.deviceId, ip, { page: typeof msg.page === 'string' ? msg.page.slice(0, 64) : undefined, sendsReady: msg.readyHandshake === true, refillPush: msg.refillPush === true, pieces: msg.pieces === true, binary: msg.binary === true });
          ws.send(JSON.stringify(authOkMessage({ deviceId: paired.deviceId, secret: paired.secret }, { focusSessionId: this.getFocusSessionId(), wall: this.wallAdvertised(), themeFiles: this.themeFilesFor(paired.deviceId) })));
          replayEarly();
        } else {
          this.recordFailedAttempt();
          // Only real password guesses count; a stale saved key alone must not lock out password sign-in.
          if (msg.password) this.authThrottle.recordFailure(ip);
          ws.send(JSON.stringify({ type: 'auth:failed', reason: 'invalid-credentials' }));
          ws.close(4001, 'Auth failed');
        }
      } catch {
        ws.send(JSON.stringify({ type: 'auth:failed', reason: 'invalid-message' }));
        ws.close(4000, 'Invalid auth message');
      } finally {
        ws.off('message', holdEarly);
      }
    };

    ws.on('message', authHandler);
    // The opening request's messages, handled like frames, under the same limits.
    for (const frame of this.firstFrames.get(req) ?? []) ws.emit('message', Buffer.from(frame), false);
    this.firstFrames.delete(req);
  }

  /** Closes sockets that stopped answering. Armed only while a client exists (idle wakes). */
  private startLiveness(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      // Hourly, so a crash does not leave a long-connected device with an old last-used date.
      if (Date.now() - this.lastUsedRefreshAt > 3_600_000) { this.lastUsedRefreshAt = Date.now(); this.devices.touchAll(Array.from(this.clients, (c) => c.deviceId)); }
      for (const client of this.clients) {
        // A large upload is one message for minutes, with the pong queued behind it: arriving bytes count as life.
        const bytesRead = (client.ws as { _socket?: { bytesRead?: number } })._socket?.bytesRead;
        if (bytesRead !== undefined && client.bytesRead !== undefined && bytesRead > client.bytesRead) client.missedPings = 0;
        client.bytesRead = bytesRead;
        const missed = (client.missedPings ?? 0) + 1;
        if (missed > MAX_MISSED_PINGS) {
          this.logDevice(client, `no answer to ${MAX_MISSED_PINGS} checks; closing`);
          // terminate(), not close(): a vanished phone never completes the handshake. Test
          // doubles lack terminate().
          const socket = client.ws as WebSocket & { terminate?: () => void };
          if (typeof socket.terminate === 'function') socket.terminate();
          else socket.close(4008, 'No response');
          this.removeClient(client);
          continue;
        }
        client.missedPings = missed;
        // A ping unanswered for a whole interval: it vanished 20-40 s ago. Its terminal sizes go back now, and return if it does.
        if (missed === 2) { client.quiet = true; this.visitors.left(client.id, 'quiet', 0); }
        try { client.ws.ping(); } catch { /* closing anyway */ }
      }
    }, PING_INTERVAL_MS);
  }

  /** A fill never completed: ask the page to refill that conversation. Older pages ignore that
   *  push, so hang up on them or they keep a copy with a hole. */
  dropAudience(audienceId: number, sessionId?: string): void {
    for (const client of this.clients) {
      if (client.audienceId !== audienceId) continue;
      if (client.refillPush && sessionId) {
        this.logDevice(client, 'fill never completed; asked to fill that conversation again');
        try { client.ws.send(JSON.stringify({ type: 'session:refill', payload: { sessionId } })); } catch { /* closing anyway */ }
        continue;
      }
      this.logDevice(client, 'fill never completed; closing so it reconnects and fills again');
      client.ws.close(4010, 'Catch-up needed');
      this.removeClient(client);
    }
  }

  /** Idempotent. */
  private leaveAudience(client: AuthenticatedClient): void {
    if (client.audienceId === undefined) return;
    this.audience?.unregisterSocket(client.audienceId);
    // Held pushes die with it.
    this.getNativeRuntime()?.fills.forget(`s${client.audienceId}`);
  }

  private heard(client: AuthenticatedClient): void {
    client.missedPings = 0; client.lastHeardAt = Date.now();
    if (client.quiet) { client.quiet = false; this.visitors.answered(client.id); }
  }

  private addClient(ws: WebSocket, deviceId: string, ip: string, opts: { sendsReady?: boolean; owner?: boolean; refillPush?: boolean; pieces?: boolean; binary?: boolean; page?: string } = {}): void {
    // A new sign-in replaces that device's older (usually dead) connection. Never for 'local'.
    if (!opts.owner) {
      for (const old of [...this.clients]) {
        if (old.owner || old.deviceId !== deviceId) continue;
        this.logDevice(old, 'replaced by a newer connection from the same device');
        try { old.ws.close(CLOSE_REPLACED, 'Replaced'); } catch { /* already gone */ }
        this.removeClient(old);
      }
    }
    // `id` is per connection, `deviceId` durable; keep them separate.
    const client: AuthenticatedClient = {
      id: randomUUID(), ws, deviceId, ip, connectedAt: Date.now(), lastHeardAt: Date.now(), owner: opts.owner === true, refillPush: opts.refillPush === true,
      pieces: opts.pieces === true && !this.local,
      binary: opts.binary === true, page: opts.page,
    };
    this.clients.add(client);
    const office = this.officePhones.get(deviceId);
    // A reloaded page has lost its editors without closing them.
    if (office && office.page !== opts.page) this.endOffice(deviceId);
    else if (office) { this.restOffice(deviceId); this.doors?.moved(deviceId, ip); setImmediate(() => office.events.emit('back')); } // after auth:ok
    // A phone gets a session's pushes only after session:open.
    if (this.audience) { client.audienceId = this.nextWatchId--; this.audience.registerSocket(client.audienceId); }
    this.startLiveness(); this.emitStatus();
    this.logDevice(client, `connected (${opts.sendsReady ? 'page announces readiness' : 'older page'})`);
    // Global state waits for `client:ready`; each session is filled by `session:open`.
    const drop = () => { this.removeClient(client); };
    ws.on('pong', () => { this.heard(client); });
    ws.on('message', (raw) => { this.heard(client); this.handleMessage(client, raw as Buffer | string).catch((err) => this.respondToFailure(client, raw as Buffer | string, err)); });
    ws.on('close', (code: number, reason: Buffer) => {
      const why = reason && reason.length ? ` (${reason.toString()})` : '';
      // Silence tells "phone went away" from "connection broke".
      const silent = Math.round((Date.now() - (client.lastHeardAt ?? client.connectedAt)) / 1000);
      this.logDevice(client, `disconnected: code ${code}${why} after ${Math.round((Date.now() - client.connectedAt) / 1000)} s, silent for ${silent} s`);
      drop();
    });
    ws.on('error', (err: Error) => {
      this.logDevice(client, `socket error: ${err?.message ?? err}`);
      drop();
    });
  }

  // --- Hello ---

  /** Session list, topic names and last status, sent on `client:ready` (the shim drops earlier pushes). */
  private sendHello(client: AuthenticatedClient): void {
    const send = (msg: { type: string; payload: unknown }) => { if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(msg)); };
    for (const session of [...this.sessionManager.listSessions(), ...(remoteChats()?.infosFor(PHONE_VIEW) ?? [])]) send({ type: 'session:created', payload: session });
    for (const [desktopId, name] of this.lastTopics) send({ type: 'session:renamed', payload: { sessionId: desktopId, name } });
    if (this.lastStatusData) send({ type: 'status:data', payload: this.lastStatusData });
  }

  // --- Message routing ---

  private async handleMessage(client: AuthenticatedClient, raw: Buffer | string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    this.lastClientActivityMs = Date.now();

    const { type, id, payload } = msg;

    // The channel table answers BEFORE the switch, applying its phone policy; never add a `case`
    // for a table name.
    const tableDef = findChannel(type);
    if (tableDef) {
      // afterReply runs after respond(), so held pushes arrive after the session:open answer.
      const afterReply: Array<() => void> = [];
      const started = Date.now();
      const outcome = await serveRemoteChannel(tableDef, payload, {
        door: 'remote', runtime: this.nativeRuntime, deviceId: client.deviceId, clientId: client.id,
        audienceId: client.audienceId, afterReply: (fn) => { afterReply.push(fn); },
        isConnected: () => client.ws.readyState === WebSocket.OPEN,
        // What only this phone's socket holds.
        remote: {
          sessionRoots: () => this.sessionRoots(), sessionCwd: (sessionId) => { const s = this.sessionManager.getSession(sessionId); return s && s.status !== 'destroyed' && typeof s.cwd === 'string' && s.cwd.length > 0 ? s.cwd : undefined; },
          watchSubscriberId: () => this.watchSubscriberId(client),
          currentWatchId: () => client.watchId,
          get watchedRoots() { return (client.watchedRoots ??= new Set<string>()); },
          mintDownload: (request) => this.downloads.mint({ ...request, chatRoots: this.sessionRoots(), owner: client.owner === true }, { deviceId: client.deviceId, socketId: client.id }),
          docCommentsSubscriberId: () => this.docCommentsSubscriberId(client),
          currentDocCommentsId: () => client.docCommentsWatchId,
          relayToOthers: (message) => {
            const data = JSON.stringify(message);
            for (const c of this.clients) {
              if (c === client) continue;
              if (c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
            }
          },
          sendToWindows: (channel, payload) => this.broadcastToWindows(channel, payload),
          pageSocketPush: (event) => sendToClient(client, event),
          // Terminal sizes a visitor sets are lent: they go back once it stops looking (lent-size.ts).
          terminal: {
            resize: (sessionId, cols, rows) => this.visitors.resized(client.id, client.deviceId, sessionId, cols, rows),
            opened: (sessionId) => this.visitors.opened(client.id, client.deviceId, sessionId),
            closed: (sessionId) => this.visitors.left(client.id, 'gone', undefined, sessionId),
          },
          acceptsBinary: () => client.binary === true,
          office: client.owner ? undefined : () => ({ sender: this.officeSender(client), doors: this.phoneDoors(), device: client.deviceId, peer: client.ip }),
          browserScreen: client.owner ? undefined : () => this.browserScreen(client),
          wall: { port: () => this.wallServer?.port() ?? null, peer: () => client.ip },
          host: { config: this.config, getClientCount: () => this.getClientCount(), getStatus: () => this.getStatus(), getDeviceList: () => this.getDeviceList() },
        },
        // Every screen: all phones (the sender included), then this computer's windows.
        broadcast: (channel, data) => {
          this.broadcast({ type: channel, payload: data });
          this.broadcastToWindows(channel, data);
        },
        desktop: client.owner ? ownerDesktopServices({ broadcast: (m) => this.broadcast(m), sessionRoots: () => this.sessionRoots(), sessionManager: this.sessionManager }) : undefined,
      }, { owner: client.owner === true });
      // Only an awaited request (it has an id) is answered.
      if (outcome.reply && id) {
        const chars = this.respond(client, type, id, outcome.payload);
        if (!client.owner && (type === 'session:open' || type === 'session:list')) this.logDevice(client, describeAnswer(type, payload, Date.now() - started, chars));
      }
      for (const fn of afterReply) { try { fn(); } catch (err) { console.warn('[remote-server] after-reply callback failed:', String(err)); } }
      return;
    }

    switch (type) {
      case 'client:ready': {
        // Once per connection.
        if (client.helloSent) break;
        client.helloSent = true;
        this.logDevice(client, 'page ready');
        this.sendHello(client);
        break;
      }
      case 'remote:timings': {
        // Push, no reply: phone load timings for the log.
        const line = describePhoneTimings(payload);
        if (line) this.logDevice(client, line);
        break;
      }
      case 'remote:ping':
        // The phone's wake check: answer at once, in every phase.
        this.respond(client, type, id, { ok: true });
        break;
      // Every feature channel is a table entry (main/ipc). remote:disconnect-client has no entry or
      // case on purpose, so it falls to `default:`.
      case 'remote:request-outcome': {
        const ids: string[] = Array.isArray(payload?.ids) ? payload.ids : [];
        const outcomes: Record<string, 'completed' | 'unknown'> = {};
        for (const requestId of ids.slice(0, 200)) {
          // A device may ask only about its own requests.
          outcomes[requestId] = requestId.split(':')[0] === client.deviceId
            ? this.outcomeOf(requestId)
            : 'unknown';
        }
        this.respond(client, type, id, { outcomes });
        break;
      }
      default: {
        // Answer at once, naming the channel; silence is a 30 s hang in the shim. No id: a push.
        if (id) {
          // Once per channel: a polled one would flood the log.
          if (!this.warnedChannels.has(type)) {
            this.warnedChannels.add(type);
            console.warn(`[RemoteServer] unhandled channel: ${type}`);
          }
          this.respond(client, type, id, {
            ok: false,
            error: `This feature isn't available over remote access yet (${type}).`,
            unsupported: true,
          });
        }
        break;
      }
    }
  }

  // --- Files over remote ---

  /** Every open session's folder, for the folder gates (main/ipc/file-gates.ts). */
  private sessionRoots(): string[] {
    return this.sessionManager.listSessions().map((s: any) => s?.cwd).filter((c: unknown): c is string => typeof c === 'string' && c.length > 0);
  }

  // Negative and descending. Starts at -1000 because ipc/buddy.ts uses -1 for a missing sender.
  private nextWatchId = -1000;
  private nextPieceId = 1;

  // Revocation is checked at each GET, so unpairing kills live links.
  readonly downloads = new RemoteDownloads({
    isDeviceRevoked: (deviceId) => this.devices.isRevoked(deviceId),
  });

  private themeFilesFor(deviceId: string): string | null {
    const token = this.devices.themeToken(deviceId);
    return token ? themeFilesBase(token) : null;
  }

  /** Allocated on first use, released on close. */
  private watchSubscriberId(client: AuthenticatedClient): number {
    if (client.watchId === undefined) {
      const watchId = this.nextWatchId--;
      client.watchId = watchId;
      // A vanished phone never sends unwatch. Tests pass a bare `{ ws }`.
      if (typeof (client.ws as any).once === 'function') {
        client.ws.once('close', () => { dropSubscriber(watchId); dropGitSubscriber(watchId); });
      }
    }
    return client.watchId;
  }

  /** As watchSubscriberId, with its own 'close' cleanup: a client may use only doc comments. */
  private docCommentsSubscriberId(client: AuthenticatedClient): number {
    if (client.docCommentsWatchId === undefined) {
      const watchId = this.nextWatchId--;
      client.docCommentsWatchId = watchId;
      if (typeof (client.ws as any).once === 'function') {
        client.ws.once('close', () => {
          dropDocCommentsSubscriber(watchId);
          // Else reconnects leak entries no unwatch can match.
          forgetWatchedTargetsFor(watchId);
        });
      }
    }
    return client.docCommentsWatchId;
  }

  // --- Helpers ---

  // A throwing handler is still answered, unless it already was.
  private respondToFailure(client: AuthenticatedClient, raw: Buffer | string, err: unknown): void { const a = failedMessageAnswer(raw, err); if (a && !this.wasAnswered(a.id)) this.respond(client, a.type, a.id, a.payload); }
  private wasAnswered(id: string): boolean { return (this.completedRequests.get(id.split(':')[0] ?? '') ?? []).some((e) => e.id === id); }

  /** Returns how many characters were sent (0 when the socket had closed). */
  private respond(client: AuthenticatedClient, type: string, id: string, payload: any): number {
    this.noteCompleted(id);
    if (client.ws.readyState !== WebSocket.OPEN) return 0;
    // Raw `bytes` go as one binary frame, or base64 for pages that did not declare binary.
    const bytes = (payload as { bytes?: unknown } | null)?.bytes;
    if (bytes instanceof Uint8Array) {
      const { bytes: _omit, ...rest } = payload as Record<string, unknown>;
      if (client.binary) {
        const frame = encodeBinaryFrame({ type: `${type}:response`, id, payload: rest }, bytes);
        client.ws.send(frame);
        return frame.length;
      }
      payload = { ...rest, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') };
    }
    const data = JSON.stringify({ type: `${type}:response`, id, payload });
    this.sendAnswer(client, data);
    return data.length;
  }

  /** Large answers go as `remote:piece` frames (see PIECE_CHARS), back to back in one call. */
  private sendAnswer(client: AuthenticatedClient, data: string): void {
    if (!client.pieces || data.length <= PIECE_CHARS) { client.ws.send(data); return; }
    const pieceId = this.nextPieceId++;
    const parts: string[] = [];
    // Splitting an emoji is safe: the lone half is escaped and rejoined.
    for (let at = 0; at < data.length; at += PIECE_CHARS) parts.push(data.slice(at, at + PIECE_CHARS));
    parts.forEach((part, i) => client.ws.send(JSON.stringify({ type: 'remote:piece', payload: { id: pieceId, i, n: parts.length, data: part } })));
  }

  /** Request ids are `<deviceId>:<generation>:<n>`, so the device is the ring's key. */
  private noteCompleted(id: string): void {
    const deviceId = id.split(':')[0];
    if (!deviceId) return;
    const now = Date.now();
    const ring = this.completedRequests.get(deviceId) ?? [];
    ring.push({ id, at: now });
    const cutoff = now - COMPLETED_RING_MS;
    let trimmed = ring.filter(e => e.at >= cutoff);
    if (trimmed.length > COMPLETED_RING_PER_DEVICE) trimmed = trimmed.slice(-COMPLETED_RING_PER_DEVICE);
    this.completedRequests.set(deviceId, trimmed);
  }

  /** 'completed' only when we can still see it. Anything else is 'unknown', deliberately. */
  private outcomeOf(id: string): 'completed' | 'unknown' {
    const deviceId = id.split(':')[0];
    const ring = this.completedRequests.get(deviceId);
    if (!ring) return 'unknown';
    const cutoff = Date.now() - COMPLETED_RING_MS;
    return ring.some(e => e.id === id && e.at >= cutoff) ? 'completed' : 'unknown';
  }

  /**
   * @param audienceIds which phones want this; omitted = all. A client without an audienceId
   * (tests) is always included.
   * @param hold lets a phone being filled keep the message until its answer is sent.
   */
  broadcast(msg: { type: string; payload: any; epoch?: string; seq?: number }, audienceIds?: readonly number[], hold?: (audienceId: number, deliver: () => void) => boolean): void {
    // Runs on EVERY PTY chunk, so skip serializing when nobody is connected.
    if (this.clients.size === 0) return;
    let data: string | null = null;
    const only = audienceIds ? new Set(audienceIds) : null;
    for (const client of this.clients) {
      if (only && client.audienceId !== undefined && !only.has(client.audienceId)) continue;
      const deliver = () => {
        if (client.ws.readyState !== WebSocket.OPEN) return;
        if (client.ws.bufferedAmount > BACKPRESSURE_CLOSE_BYTES) {
          this.logDevice(client, 'not reading fast enough; closing');
          client.ws.close(CLOSE_TOO_SLOW, 'Too slow');
          return;
        }
        data ??= JSON.stringify(msg);
        client.ws.send(data);
      };
      if (hold && client.audienceId !== undefined && hold(client.audienceId, deliver)) continue;
      deliver();
    }
  }

  /** To this device's own screen only, never a visiting browser. */
  tellOwnPage(msg: { type: string; payload: unknown }): void {
    const data = JSON.stringify(msg);
    for (const c of this.clients) if (c.owner && c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
  }

  // --- Rate limiting ---

  /** Slow, never refuse, during a burst of failures. */
  private shouldSlowConnection(): boolean {
    if (Date.now() > this.hostFailures.resetAt) {
      this.hostFailures = { count: 0, resetAt: 0 };
      return false;
    }
    return this.hostFailures.count >= HOST_FAILURES_BEFORE_SLOWDOWN;
  }

  private recordFailedAttempt(): void {
    if (Date.now() > this.hostFailures.resetAt) {
      this.hostFailures = { count: 1, resetAt: Date.now() + RATE_LIMIT_WINDOW_MS };
    } else {
      this.hostFailures.count++;
    }
  }

  private clearFailedAttempts(): void {
    this.hostFailures = { count: 0, resetAt: 0 };
  }
}

