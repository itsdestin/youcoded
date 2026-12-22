import { spawn, execFile, ChildProcess } from 'child_process';
import type { ClaudeControlBridge } from './claude-control-bridge';
import type { QueueWorkerCommand } from './claude-queue-transport';
import type { ClaudeControlRequest, ClaudeControlResult } from '../shared/claude-control-types';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { app } from 'electron';
import { SessionInfo, SessionProvider } from '../shared/types';
import type { ModelBinding } from '../shared/provider-types';
import { EventEmitter } from 'events';
import { log } from './logger';
import { SessionCleanup, type CleanupFn } from './session-cleanup';
import { NEW_SESSION } from '../shared/session-title';
import { claudeStartMode, userDefaultMode, projectDefaultMode, refreshUserDefaultMode, refreshProjectDefaultMode } from './claude-start-mode';
import { talkOnlySettingsPath } from './talk-only-settings';
import { deployClaudeCodeLinkMcp } from './claude-code-mcp';
import { deployClaudeCodeDocCommentsMcp } from './claude-code-doc-comments-mcp';
import { browserRelayAttachment } from './assistant-browser/claude-code-browser-mcp';
import { deployClaudeCodePagesMcp, personalPagesRoot } from './claude-code-pages-mcp';

// Optional — which may not be installed; fall back to bare command name
let whichSync: ((cmd: string) => string) | null = null;
try { const w = require('which'); whichSync = w.sync; } catch { /* noop */ }

export interface CreateSessionOpts {
  name: string;
  cwd: string;
  skipPermissions: boolean;
  cols?: number;
  rows?: number;
  /** Resume a previous session by its Claude Code session ID */
  resumeSessionId?: string;
  model?: string;
  /** A permission mode the chat brought from another device, already capped (carried-start.ts); set only by the start path in ipc-handlers.ts, never read from a caller. */
  startMode?: string;
  /** On a resume: the person set the Skip permissions switch for THIS resume, so it beats the chat's own last mode (carried-start.ts). Absent = `skipPermissions` is only a default. */
  skipPermissionsChosen?: boolean;
  /** This chat's own effort level and the settings file that starts it with its own Fast mode (chat-modes.ts launchModesOf, launch-fast-settings.ts); set only by the start path in ipc-handlers.ts, never read from a caller. */
  launchEffort?: string;
  launchFastSettings?: string;
  /** The same Fast value as a boolean, for a talk-only chat (it carries it in its own settings file: two `--settings` do not combine). */
  launchFast?: boolean;
  /** Which CLI backend to launch — defaults to 'claude' */
  provider?: SessionProvider;
  /** Native-runtime model binding (provider='native' only). Required for a
   *  fresh native session; on resume the binding comes from the stored header. */
  binding?: ModelBinding;
  /** Native-runtime harness preset id (provider='native', fresh create only) —
   *  'assistant' | 'coder'. On resume the preset comes from the stored header.
   *  ipc-handlers threads it into nativeHost.create() and re-stamps the resolved
   *  id back onto the returned SessionInfo. */
  preset?: string;
  /** Optional text to prefill into the input bar after the session is selected.
   *  Forwarded into SessionInfo so the renderer can pick it up on session-created. */
  initialInput?: string;
  /** provider='shell' only: proof that this session was built by
   *  prepareRunInTerminal() and its command was therefore validated. A module
   *  -private Symbol, so it cannot be forged from a JSON payload or written by
   *  a caller that did not import it — see the check in createSession. */
  shellToken?: symbol;
  /** provider='shell' only: a command to TYPE onto the shell's prompt. It is
   *  never run for the user — no trailing carriage return is written, so the
   *  line just sits there and the user presses Enter (or edits it, or clears
   *  it). Written after the PTY's first output; see the flush below. */
  initialCommand?: string;
  /** Set ONLY by the Mesh's start path (mesh-move-host.ts). The project folder MUST exist: a missing one throws here instead of the silent $HOME
   *  fallback below, which would resume the chat in the wrong place (or, for a native chat, start a fresh empty one under the same id). */
  meshStart?: boolean;
  /** Talk-only (design 5.4): the chat's project is on another device. `cwd` is a scratch folder; `transcriptCwd` is the project path the chat's file is
   *  filed under (Claude Code finds a conversation by id in every project folder, so the file stays where the mesh placed it and new rows go to it). */
  talkOnly?: { transcriptCwd: string | null };
  /** Text added to the assistant's instructions for this one start (talk-only and "files are back" notes; mesh/talk-only-words.ts). Never written into the chat. */
  contextNote?: string;
}

/** Which shell a `provider: 'shell'` session spawns.
 *  WHY $SHELL and not a hardcoded bash: this session exists so the user can run
 *  a command in THEIR terminal, and a command they'd paste into fish should
 *  behave the way it does in fish. Windows has no $SHELL, so PowerShell — the
 *  shell every supported Windows build ships — is the fixed answer there. */
export function resolveShellCommand(): string {
  if (process.platform === 'win32') return 'powershell.exe';
  return process.env.SHELL || '/bin/sh';
}

/** 'fish' from '/usr/bin/fish', 'powershell' from 'powershell.exe'.
 *  The session strip and header show this, so it has to read like a name. */
export function shellDisplayName(command: string): string {
  return path.basename(command).replace(/\.(exe|cmd|bat)$/i, '');
}

// Minted only by prepareRunInTerminal below, and demanded by createSession for
// every provider:'shell' session. This is what makes "the validator cannot be
// skipped" a fact rather than a convention: a second creation site written any
// other way — a different quoting style, a const, a spread, a whole new file —
// throws instead of opening an unvalidated shell.
const RUN_IN_TERMINAL_TOKEN = Symbol('run-in-terminal');

// Characters that must never appear in a command the app types onto a shell
// prompt. TAB is in the set too: at a prompt it triggers completion, which can
// rewrite the very line the user is about to press Enter on.
const CONTROL_CHARS = /[\r\n\t\x00-\x08\x0b-\x1f\x7f]/;
const CONTROL_CHAR_NAMES: Record<string, string> = {
  '\r': 'a carriage return',
  '\n': 'a line feed',
  '\t': 'a tab',
};

/**
 * Resolve the shell for a "Run in terminal" session and refuse anything that
 * must not be typed into it. THROWS with the real reason; both entry points
 * (the Electron handler and the remote WebSocket case) go through here so
 * neither can skip a check the other makes.
 *
 * WHY a carriage return is the whole point of this function: the command is
 * written to the PTY verbatim and the app deliberately does not append a
 * carriage return, because pressing Enter is the user's decision. But a `\r`
 * ALREADY INSIDE the string is the same keypress — measured on real bash, zsh
 * and fish, `echo a\recho b` runs on its own with nobody touching the keyboard.
 * "We didn't add one" is not the same property as "there isn't one", and the
 * command reaches here from a WebSocket frame an authenticated remote browser
 * controls, and (in future) from a prerequisite table that could be CRLF-shaped
 * on Windows.
 *
 * A LINE FEED SUBMITS TOO, and is refused for exactly the same reason: GNU
 * readline binds C-j to accept-line just as it binds C-m, so `\n` runs the
 * line on bash and zsh (measured, both). Do not "relax" this to allow it.
 * What IS allowed, deliberately, is everything a real install command needs —
 * `;`, `&&`, `|`, `$( )`, quotes, spaces and non-ASCII all pass, because none
 * of them submits a line.
 */
export function prepareRunInTerminal(command: unknown): { shell: string; command: string; shellToken: symbol } {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Run in terminal was given no command to type.');
  }
  const found = CONTROL_CHARS.exec(command);
  if (found) {
    const ch = found[0];
    const name = CONTROL_CHAR_NAMES[ch] ?? `a control character (U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')})`;
    // Counted the way a person counts: characters, starting at 1. found.index is
    // a UTF-16 offset, which is off by one from that and wrong again for every
    // astral character (an emoji in a path) sitting before the offender.
    const position = [...command.slice(0, found.index)].length + 1;
    throw new Error(
      `Run in terminal refused this command: it contains ${name} at character ${position}, ` +
      `which would run it without you pressing Enter. Copy the command instead.`
    );
  }
  const shell = resolveShellCommand();
  // A $SHELL pointing at a shell that is no longer installed would otherwise
  // spawn-fail asynchronously, AFTER this call has already resolved — the user
  // would see Settings close, a session pill flash and vanish, and no error at
  // all. Name the actual path so the message is actionable.
  // Only absolute paths are checked: Windows spawns the bare name
  // 'powershell.exe' and lets the PTY worker resolve it through PATH.
  if (path.isAbsolute(shell) && !fs.existsSync(shell)) {
    throw new Error(`Run in terminal could not start a terminal: your shell (${shell}) does not exist on this computer.`);
  }
  return { shell, command, shellToken: RUN_IN_TERMINAL_TOKEN };
}

type ClaudeControls = Pick<ClaudeControlBridge, 'prepare' | 'execute' | 'isReady' | 'closeSession' | 'close' | 'on'>;
interface SessionManagerOptions {
  claudeControls?: ClaudeControls;
  detectClaudeMods?: () => Promise<boolean>;
  /** Phone only: a folder for Claude Code's cross-session messaging socket. WHY (2026-11-01 phone test): Claude Code refuses
   *  any socket folder with an ancestor owned by someone other than you or root, and Android's /data belongs to the system
   *  account, so every session printed "Cross-session messaging is off". Its own --messaging-socket-path option skips that walk
   *  (checked on the phone: warning gone with it, present without). One socket per session, so two sessions never share one. */
  claudeMessagingSocketDir?: string;
}

/** WHY: unknown major/minor families keep the existing path until their mod contracts are checked. */
export function supportsClaudeControlVersion(value: string): boolean {
  const match = /^2\.1\.(\d+)(?:\s|$)/.exec(value.trim());
  return !!match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) >= 300;
}

/** A write to a pipe the other end has closed (EPIPE, or its twin ERR_STREAM_DESTROYED). */
function isClosedPipe(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 'EPIPE' || e?.code === 'ERR_STREAM_DESTROYED' || /EPIPE/.test(String(e?.message ?? ''));
}

function detectClaudeMods(): Promise<boolean> {
  if (process.env.YOUCODED_CC_MODS === '0') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('claude', ['--version'], { timeout: 5000, maxBuffer: 4096, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      resolve(!error && supportsClaudeControlVersion(stdout));
    });
  });
}

interface ManagedSession {
  info: SessionInfo;
  /** Undefined on the unchanged legacy/shell path; false while an enabled bridge launch awaits PTY spawn. */
  ptyReady?: boolean;
  controlPreparing?: boolean;
  /** True once launch() has handed 'spawn' to the worker. Before that, no terminal can exist. */
  spawnSent?: boolean;
  controlsAttached?: boolean;
  /** WHY (reviewer item 2): a talk-only chat refuses /clear and /resume (Claude Code would take a new conversation id and file it under the scratch folder, where no other device ever sees it). */
  talkOnly?: boolean;
  /** The line being typed straight into the terminal of a talk-only chat (see sendInput). */
  typedLine?: string;
  pendingResize?: { cols: number; rows: number };
  // Native sessions have NO PTY worker — their turn loop lives in a
  // HarnessSession owned by NativeSessionHost (ipc-handlers wires it up after
  // createSession returns). Every `session.worker.X` access is guarded.
  worker?: ChildProcess;
  /** The conversation a `--resume` launch was asked for. WHY (review
   *  2026-09-23, F7): the desktop→Claude id map fills in only when Claude
   *  Code's first hook arrives, seconds later; until then this is the only
   *  record of which conversation the session holds, and without it a second
   *  resume in that window opened a second tab. */
  resumedConversation?: string;
}

export type HandoffStopResult = { status: 'stopped' } | { status: 'unknown' };

/** How long after a worker's process exits we wait for its channel to close before calling the exit unexpected. */
const EXIT_SETTLE_MS = 500;

export class SessionManager extends EventEmitter {
  #quitting = false;
  private sessions = new Map<string, ManagedSession>();
  private handoffStops = new Map<string, { worker: ChildProcess; promise: Promise<HandoffStopResult>; finish: (result: HandoffStopResult) => void }>();
  private handoffStopping = new Set<string>();
  private static readonly HANDOFF_STOP_TIMEOUT_MS = 15000;
  private pipeName: string = '';
  private readonly controlOptions: SessionManagerOptions;
  private controlSupport?: Promise<boolean>;
  private queueWorkerCalls = 0;
  // WHY (R-4): one list of per-chat tidy-ups, run when the chat ends on ANY exit path below
  // (destroy, worker crash, spawn failure, channel closed). Owners sign up with onSessionClose().
  readonly cleanup = new SessionCleanup();

  /** Run `fn` when chat `id` ends. Returns an un-register function. */
  onSessionClose(id: string, fn: CleanupFn): () => void { return this.cleanup.register(id, fn); }

  constructor(options: SessionManagerOptions = {}) {
    super();
    this.controlOptions = options;
    void refreshUserDefaultMode(); // learn the person's own default mode before the first session starts
    // WHY: a secret/held poll cannot outlive its app-owned CLI, including natural worker failures.
    if (options.claudeControls) {
      this.on('session-exit', (id: string) => options.claudeControls!.closeSession(id));
      options.claudeControls.on('stop-targeted', (id: string, requestId: string, userUuid?: string | null) => {
        if (this.sessions.has(id)) this.emit('claude-control-stop-targeted', id, requestId, userUuid);
      });
      options.claudeControls.on('settled', (id: string, request: ClaudeControlRequest, result: ClaudeControlResult) => {
        if (this.sessions.has(id)) this.emit('claude-control-settled', id, request, result);
      });
    }
  }

  /** Production bridge capability for instance-level queue wiring; legacy/test control adapters have no queue door. */
  claudeBridgeForQueues(): ClaudeControlBridge | undefined {
    const controls = this.controlOptions.claudeControls;
    if (!controls || !('setQueueInitializer' in controls) || !('attachQueueTransport' in controls)) return undefined;
    return controls as ClaudeControlBridge;
  }

  setPipeName(name: string) {
    this.pipeName = name;
  }

  /** WHY (launch speed, 2026-12-01): the phone's backend opens its door before its start-up chores (hook scripts,
   *  settings, MCP servers) finish, so the app can list chats ~0.25 s sooner. A terminal must still never start before
   *  those chores are done: Claude Code reads the settings and hook scripts when it starts, and the hook socket name
   *  (setPipeName) is only final once the relay is up. Sessions created meanwhile exist at once but start their
   *  program when this settles; input waits on ptyReady as it already does while controls are prepared. */
  private launchGate: Promise<unknown> | null = null;
  setLaunchGate(gate: Promise<unknown>): void {
    this.launchGate = gate;
    void gate.catch(() => {}).finally(() => { if (this.launchGate === gate) this.launchGate = null; }); // benign: the gate's owner logs its own failures; this only forgets the gate
  }

  /**
   * One place that numbers every terminal chunk in the session's record, and answers where it sits (epoch and offset). Set by the core
   * (ipc-handlers) so the stream is kept WHETHER OR NOT the phone server is running; it used to be noted only by RemoteServer, so with remote
   * access off the record had no terminal bytes and the computer's own reading of the screen (session-screens.ts) had nothing to start from.
   * The result rides the `pty-output` event as its third argument, so every listener sees the same position.
   */
  private chunkNoter: ((sessionId: string, data: string) => { epoch: string; offset: number } | null) | null = null;
  setChunkNoter(fn: ((sessionId: string, data: string) => { epoch: string; offset: number } | null) | null): void { this.chunkNoter = fn; }

  /** Each PTY session's current size (the spawn size, then every resize), so a headless copy of its terminal lays text out at the same width. */
  private readonly ptySizes = new Map<string, { cols: number; rows: number }>();
  getPtySize(id: string): { cols: number; rows: number } | null { return this.ptySizes.get(id) ?? null; }

  /** Read the folder's own default permission mode before a start, so it is respected the first time (claude-start-mode.ts). Never throws. */
  async primeStartMode(cwd: string | undefined): Promise<void> { await refreshProjectDefaultMode(cwd); }

  createSession(opts: CreateSessionOpts): SessionInfo {
    // WHY: every session on every door is minted here (desktop windows, the
    // remote/phone server, the Android backend, dev tools, Run in terminal), and
    // a `session.create` call with no name made a session whose `name` was
    // undefined — the header crashed the whole window on it. A missing or blank
    // name gets the same default the New session button sends; a real name is
    // kept exactly as given.
    if (typeof opts.name !== 'string' || opts.name.trim() === '') opts = { ...opts, name: NEW_SESSION };
    const provider: SessionProvider = opts.provider || 'claude';
    // Resolve CWD: fall back to home directory if empty or nonexistent.
    const cwdExists = !!opts.cwd && fs.existsSync(opts.cwd);
    // Diagnostic (2026-07-12): a RESUME whose cwd was provided but doesn't exist
    // means upstream row resolution produced a bad path — silently falling back
    // to $HOME then runs `claude --resume` in the WRONG project (this is exactly
    // how the greedy-slug bug surfaced as "every session resumed from home"). The
    // Resume Browser now gates resume on resolvable rows and the slug walk is
    // fixed, so this should be rare; the warning makes any regression VISIBLE
    // instead of a silent wrong-directory resume. Behavior is unchanged.
    if (!cwdExists && opts.cwd && opts.resumeSessionId) {
      // Persisted breadcrumb (2026-08-12): this was a bare console.warn, which goes
      // only to Electron stdout — invisible in a shipped build. log() lands it in
      // ~/.claude/desktop.log where the next wrong-resume investigation can find it.
      log('WARN', 'SessionManager', 'resume cwd does not exist — falling back to home; resume may open the wrong project', {
        resumeSessionId: opts.resumeSessionId, cwd: opts.cwd,
      });
    }
    // WHY (talk-only engine): a chat the Mesh starts must never run in $HOME. The mesh checks the folder before it asks, so a miss here means it vanished
    // in between; refuse loudly and let the chat stay where it is.
    if ((opts.meshStart || opts.talkOnly) && !cwdExists) throw new Error('mesh-start-folder-missing');
    const resolvedCwd = cwdExists ? opts.cwd! : os.homedir();

    // Native branch (platform roadmap Phase 1): no PTY worker — the turn loop
    // runs in a HarnessSession that ipc-handlers starts AFTER this returns
    // (SessionManager stays PTY-focused; it does not construct HarnessSession).
    // On resume the id MUST equal the resumed id so the HarnessSession the host
    // rebuilds and the SessionInfo the renderer holds share one identity.
    if (provider === 'native') {
      // Resume reads the binding from the stored session header; a fresh native
      // session must be given one up front.
      if (!opts.resumeSessionId && !opts.binding) {
        throw new Error('SessionManager: a new native session requires a model binding.');
      }
      const nativeId = opts.resumeSessionId || randomUUID();
      const nativeInfo: SessionInfo = {
        id: nativeId,
        name: opts.name,
        cwd: resolvedCwd,
        permissionMode: 'normal',
        skipPermissions: false,
        status: 'active',
        createdAt: Date.now(),
        provider: 'native',
        model: opts.binding?.modelId,
        // Seed the resolved-preset badge on the FIRST push for a fresh create
        // (opts.preset is the user's pick, which equals the resolved id for the
        // two built-ins). ipc-handlers re-stamps the authoritative resolved id
        // after nativeHost.create/resume. On RESUME the id is header-derived and
        // unknown here (left absent). It does NOT reach the live pill via the
        // re-stamp — session:created is sent before create/resume awaits, so the
        // renderer patches the pill from the SESSION_CREATE invoke's RETURN value
        // (App.createSession / handleResumeSession), which carries the re-stamped id.
        ...(opts.preset && !opts.resumeSessionId ? { harnessId: opts.preset } : {}),
        ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
        ...(opts.talkOnly?.transcriptCwd ? { projectNotHere: opts.talkOnly.transcriptCwd } : {}),
      };
      this.sessions.set(nativeId, { info: nativeInfo });
      this.emit('session-created', nativeInfo);
      return nativeInfo;
    }

    const id = randomUUID();

    // A shell session is the plain terminal: the user's own shell, no args, and
    // none of the Claude Code wiring below (no --resume/--model flags, no
    // SendUserLink MCP config, and — set at the spawn message — no hook pipe and
    // no session id for hooks to correlate, so nothing watches a transcript for
    // it because there is no transcript).
    const isShell = provider === 'shell';
    // The validator cannot be skipped. Every shell session must carry the token
    // prepareRunInTerminal mints, so there is no second way to open one: a
    // remote client's JSON payload cannot contain a Symbol, and a new call site
    // in main that forgets the validator fails here instead of handing the user
    // an unchecked command — or an attacker-chosen cwd — at a live prompt.
    if (isShell && opts.shellToken !== RUN_IN_TERMINAL_TOKEN) {
      throw new Error('SessionManager: a shell session must be created through prepareRunInTerminal().');
    }
    const shellCommand = isShell ? resolveShellCommand() : '';

    // Always use system Node.js — Electron's binary can't load node-pty.
    // Resolve via which() for Windows where Electron's PATH may differ.
    // Resolved HERE, ahead of the args, because the SendUserLink MCP config
    // below names this same interpreter for Claude Code to spawn the server with.
    let nodePath = 'node';
    try { if (whichSync) nodePath = whichSync('node'); } catch { /* use bare 'node' */ }

    // Build Claude CLI args. A shell session takes none of them — `$SHELL`
    // spawns bare.
    const args: string[] = [];
    // The mode Claude Code is told to start in, and so what the badge shows at once (claude-start-mode.ts).
    // WHY (2026-12-21): a chat-only start (project not on this device) never skips permissions, whatever the chat, the caller or a settings file says; its mode is named so none of those decides it.
    if (opts.talkOnly) opts = { ...opts, skipPermissions: false, startMode: 'normal' };
    const startMode = claudeStartMode(!!opts.skipPermissions, projectDefaultMode(resolvedCwd) ?? userDefaultMode(), opts.startMode);
    void refreshUserDefaultMode(); void refreshProjectDefaultMode(resolvedCwd); // for the next session (claude-start-mode.ts)
    if (!isShell) {
      args.push(...startMode.args);
      if (opts.resumeSessionId) {
        args.push('--resume', opts.resumeSessionId);
      }
      if (opts.model) {
        args.push('--model', opts.model);
      }
      // WHY at launch (2026-12-19): the chat's own effort and Fast mode apply to this session only and write nothing over the device's saved defaults; nothing is typed, so no command row appears in the chat
      if (opts.launchEffort) args.push('--effort', opts.launchEffort);
      // not for a talk-only chat: it passes its own `--settings` file below (with the Fast value inside it), because two `--settings` flags do not combine
      if (opts.launchFastSettings && !opts.talkOnly) args.push('--settings', opts.launchFastSettings);
      // WHY (talk-only engine): no built-in tool at all (no file reading or writing, no commands, no web), and no MCP server except the ones this app
      // attaches below. `--strict-mcp-config` makes Claude Code ignore the person's own MCP servers (any of which could read files or run commands).
      // The note rides the assistant's instructions: nothing in the chat's own file is touched.
      // WHY `--restricted` too (reviewer item 6, probed on Claude Code 2.1.341 with a temp home): with only `--tools "" --strict-mcp-config`, the person's OWN hooks (a SessionStart and a
      // UserPromptSubmit shell command) still ran on this device. `--restricted` makes Claude Code ignore the user, project and local settings files (their hooks, plugins and custom
      // commands) and start no plugin language servers; it keeps the servers named by `--mcp-config` (the app's own SendUserLink) and hooks passed with `--settings`.
      // What this costs: the app's own hook relay lives in the user settings file, so for a talk-only chat it does not run. Chat text comes from the transcript file, not from hooks;
      // only permission asks and Claude Code's own session-start report ride the relay, and a chat with no tools has no permission asks (docs/cc-dependencies.md).
      if (opts.talkOnly) {
        args.push('--tools', '', '--strict-mcp-config', '--restricted');
        // WHY the app's own relay is passed back in (live run, round 3): without it the chat view never learns the session started (the SessionStart report names the transcript and
        // ends "Initializing"), so a talk-only chat stayed unusable. Probed on 2.1.341, temp HOME: with `--restricted`, hooks given through `--settings <file>` DO run (SessionStart and UserPromptSubmit),
        // while the person's own hooks in their settings file do not. A FILE, not inline JSON: quotes in an argument are unsafe on a Windows `.cmd` shim.
        // (the file itself is written, async, before the start: talk-only-settings.ts)
        args.push('--settings', talkOnlySettingsPath(app.getPath('userData'), opts.launchFast));
      }
      // WHY `--system-prompt-snapshot off` with the note (live run, round 4; probed on 2.1.341, temp HOME): by default Claude Code records the assistant's instructions on a conversation's FIRST request and reuses that
      // record on every resume, ignoring a different `--append-system-prompt` (resumed with a new note: the note never appeared; with `off`: it did). Without this the "files are elsewhere" and "files are back" notes never
      // reached the model. `off` only affects the starts that carry a note; an ordinary resume keeps the recorded instructions.
      if (opts.contextNote) args.push('--system-prompt-snapshot', 'off', '--append-system-prompt', opts.contextNote);
      // Short name: a socket path is capped near 108 characters, and the phone's app folder is already ~50 of them.
      if (this.controlOptions.claudeMessagingSocketDir) {
        args.push('--messaging-socket-path', path.join(this.controlOptions.claudeMessagingSocketDir, `ccmsg-${id.slice(0, 8)}.sock`));
      }
      // Attach this session's app-owned MCP servers. Claude Code's
      // `--mcp-config`/`--allowedTools` are both variadic ("Load MCP servers
      // from JSON files or strings (space-separated)" / "Comma or space-
      // separated list of tool names to allow" — `claude --help`, verified
      // against the installed 2.1.283 CLI): ONE occurrence of each flag,
      // carrying every server/tool this session needs, rather than repeating
      // either flag per server — repeating a flag commander-style CLIs treat
      // as "last value wins" is exactly the failure mode that would silently
      // un-approve SendUserLink the moment a second server's own
      // `--allowedTools` occurrence landed after it. SendUserLink's config
      // path and tool name are pushed FIRST so session-manager.test.ts's own
      // "first --mcp-config/--allowedTools value" assertions keep working
      // unchanged.
      const mcpConfigPaths: string[] = [];
      const allowedToolNames: string[] = [];
      // Give this session YouCoded's SendUserLink tool (claude-code-mcp.ts) —
      // Claude Code has no link deliverable of its own. Best-effort: if the
      // deploy throws (read-only userData, disk full) the session still starts,
      // just without the link tool. Pushing a --mcp-config path that does not
      // exist would instead be a hard startup failure for the whole session.
      try {
        const link = deployClaudeCodeLinkMcp(app.getPath('userData'), nodePath);
        mcpConfigPaths.push(link.configPath);
        allowedToolNames.push(...link.args.slice(link.args.indexOf('--allowedTools') + 1));
      } catch (err) {
        log('WARN', 'SessionManager', 'SendUserLink MCP deploy failed — this session starts without the link tool', { error: String(err) });
      }
      // Give this session the six document-comment tools (doc-comments build
      // design §5, §9, T9a/T9b) — `ReadFileComments` alone is pre-approved
      // (a read never mutates anything); the five mutation tools are
      // deliberately NOT allow-listed here (§5.2a's Word/Excel-vs-plain-text
      // split can't be expressed as a tool-name allow-list — see
      // claude-code-doc-comments-mcp.ts's own header for the real mechanism,
      // main.ts's permission-auto-approve wiring). `resolvedCwd` becomes the
      // ONE trusted project root every tool call on this surface is
      // contained to — never a value the model can influence.
      // WHY the three app tool servers below are skipped for a talk-only chat: they read and write files in the folder (document comments, page data) or
      // drive a browser; the decided behaviour is no files and no commands on this device. Only SendUserLink (shows the person a link) stays.
      if (!opts.talkOnly) try {
        const docComments = deployClaudeCodeDocCommentsMcp(app.getPath('userData'), nodePath, resolvedCwd);
        mcpConfigPaths.push(docComments.configPath);
        allowedToolNames.push(...docComments.allowedTools);
        // A PRIVATE event, never forwarded to the renderer/IPC (unlike
        // 'session-created', which ipc-handlers.ts sends verbatim to the
        // owning window) — `token` is this session's own request-
        // authentication secret (adversarial review 2026-09-27, finding #1)
        // and must never reach anywhere a renderer-side script (a malicious
        // skill's injected UI, or just ordinary DevTools) could read it back
        // and forge a pending-mutation request with it. `serverId` (finding
        // #2) is likewise session-private: it is the exact string
        // `shouldAutoApproveDocComment` needs to recognize THIS session's
        // own MCP tool calls, and leaking it would only help something try
        // to impersonate this session's server, never help the user. Both
        // listeners live in ipc-handlers.ts (the queue) and main.ts (the
        // permission check) — see each file's own comment at its listener.
        // `deployDir` (T9c/T20 review, finding #3) lets ipc-handlers.ts
        // delete this session's own deploy directory on session-exit —
        // never sent to the renderer either, though it carries no secret of
        // its own (a plain filesystem path).
        this.emit('doc-comments-mcp-attached', id, resolvedCwd, docComments.token, docComments.serverId, docComments.deployDir);
      } catch (err) {
        log('WARN', 'SessionManager', 'doc-comments MCP deploy failed — this session starts without comment tools', { error: String(err) });
      }
      // Page data (finance dashboard): read any page's saved data freely; a change asks with the normal
      // permission card, because UpdatePageData is deliberately left off --allowedTools. Best-effort, like the others.
      if (!opts.talkOnly) try {
        const pages = deployClaudeCodePagesMcp(app.getPath('userData'), nodePath, [personalPagesRoot() ?? '', resolvedCwd ? path.join(resolvedCwd, 'Pages') : '']);
        if (pages) { mcpConfigPaths.push(pages.configPath); allowedToolNames.push(...pages.allowedTools); }
      } catch (err) {
        log('WARN', 'SessionManager', 'pages MCP deploy failed — this session starts without page-data tools', { error: String(err) });
      }
      // The Browser (2026-10-13): the relay was deployed once at startup
      // (claude-code-browser-mcp.ts, async — no file write here). All seven
      // tools are pre-approved: the Browser asks the person with its own card,
      // the same rules native sessions get. Null until startup finished.
      const browserRelay = opts.talkOnly ? null : browserRelayAttachment();
      if (browserRelay) { mcpConfigPaths.push(browserRelay.configPath); allowedToolNames.push(...browserRelay.allowedTools); }
      if (mcpConfigPaths.length) args.push('--mcp-config', ...mcpConfigPaths);
      if (allowedToolNames.length) args.push('--allowedTools', ...allowedToolNames);
      // The docx/xlsx pending-mutation queue's main-process half (T9b) is
      // started/stopped from ipc-handlers.ts's own `doc-comments-mcp-
      // attached`/`session-exit` listeners, not here — see that file's own
      // comment for why (a real chokidar watcher on `resolvedCwd` would
      // otherwise leak into every session-manager.test.ts case, which shares
      // one `cwd` across dozens of tests with no listeners attached).
    }

    // Spawn a separate Node.js process for node-pty so it uses Node's
    // native binary instead of Electron's (which requires electron-rebuild).
    // We use spawn with 'node' (system Node) + IPC channel instead of fork()
    // because fork() uses Electron's Node.js which has the same ABI mismatch.
    // In packaged builds, pty-worker.js is unpacked from the asar archive
    // so that system Node.js can access it (node can't read asar files).
    let workerPath = path.join(__dirname, 'pty-worker.js');
    if (app.isPackaged) {
      const unpackedPath = workerPath.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
      if (fs.existsSync(unpackedPath)) {
        workerPath = unpackedPath;
      } else {
        log('ERROR', 'SessionManager', 'Unpacked worker not found, using asar path', { path: unpackedPath });
      }
    }
    const worker = spawn(nodePath, [workerPath], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });

    const info: SessionInfo = {
      id,
      name: opts.name,
      cwd: resolvedCwd,
      // A shell session has no Claude Code mode; it keeps the old plain value.
      permissionMode: isShell ? (opts.skipPermissions ? 'bypass' : 'normal') : startMode.badge,
      skipPermissions: opts.skipPermissions,
      status: 'active',
      createdAt: Date.now(),
      provider,
      // A shell session has no model — nothing in it talks to one.
      model: isShell ? undefined : opts.model,
      // Carry initialInput through so the renderer can prefill the input bar.
      // Omit the key entirely when undefined to keep the object clean.
      ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
      // The shell's own name is how the strip and header label this session —
      // it has no model alias and no harness preset to label it with.
      ...(isShell ? { shellName: shellDisplayName(shellCommand) } : {}),
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts.talkOnly?.transcriptCwd ? { projectNotHere: opts.talkOnly.transcriptCwd } : {}),
      // Until its first hook (markStarted), a Claude Code session is still on
      // its startup dialogs — see SessionInfo.awaitingStart.
      ...(provider === 'claude' ? { awaitingStart: true } : {}),
    };

    const preparingControls = !isShell && !!this.controlOptions.claudeControls;
    const gate = this.launchGate; // see setLaunchGate
    const session: ManagedSession = { info, worker, ...(preparingControls ? { ptyReady: false, controlPreparing: true } : gate ? { ptyReady: false } : {}), ...(opts.resumeSessionId ? { resumedConversation: opts.resumeSessionId } : {}), ...(opts.talkOnly ? { talkOnly: true } : {}) };
    this.sessions.set(id, session);
    // WHY: session-created observers immediately construct the host's screen
    // reader. Publish the same geometry we send to the worker BEFORE that event;
    // otherwise a 100-column ConPTY screen is decoded as 80 columns until resize.
    const spawnSize = { cols: opts.cols || 80, rows: opts.rows || 24 };
    this.ptySizes.set(id, spawnSize);
    this.emit('session-created', info);

    // Handle spawn failure (e.g., node not on PATH) — without this,
    // the unhandled 'error' event would crash the Electron main process.
    let workerGone = false;
    worker.on('error', (err) => {
      workerGone = true;
      this.handoffStops.get(id)?.finish({ status: 'unknown' });
      this.handoffStopping.delete(id);
      // WHY (shutdown noise): destroyAll() closes each worker's pipe on purpose, and a write to it then fails with EPIPE. That is the app quitting, not a spawn failure, so it is one quiet line;
      // the same error at any other time (or any other error while quitting) is still an ERROR.
      if (this.#quitting && isClosedPipe(err)) log('INFO', 'SessionManager', 'Worker pipe closed during shutdown (expected)', { sessionId: id });
      else log('ERROR', 'SessionManager', 'Worker spawn failed', { sessionId: id, error: String(err) });
      if (this.sessions.has(id)) {
        this.sessions.get(id)!.info.status = 'destroyed';
        this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
        this.emit('session-exit', id, 1);
        // WHY (R-4): the registry runs right after the exit event on every exit path
        this.cleanup.closeSession(id);
      }
    });

    // Drain stderr so the pipe buffer doesn't fill up and cause backpressure.
    worker.stderr?.on('data', (chunk: Buffer) => {
      log('ERROR', 'SessionManager', 'Worker stderr', { sessionId: id, output: chunk.toString() });
    });

    // The command a "Run in terminal" shell session was created for. It waits
    // here until the shell has produced its FIRST OUTPUT.
    //
    // WHY not write it at spawn time: a shell that is still starting up may
    // never see input typed before its line editor exists, and the terminal
    // then opens empty with no sign of what the user was meant to run. Writing
    // on spawn only works because the kernel's tty buffer happens to hold the
    // bytes until the shell reads them — luck, not a guarantee, and a shell
    // that flushes its input at startup would silently swallow it.
    // Waiting for output costs nothing and does not depend on that.
    // (The first frame is usually the shell's terminal-capability QUERY rather
    // than its prompt; by the time it lands, the shell is reading input.
    // Measured on fish, zsh and bash by test-engine/probe-shell-command.mjs,
    // which also carries the fallback to reach for if a shell ever fails:
    // wait for output to go quiet, not just to start.)
    let pendingCommand: string | null =
      isShell && opts.initialCommand ? opts.initialCommand : null;
    const flushCommand = () => {
      if (pendingCommand === null) return;
      const command = pendingCommand;
      pendingCommand = null;
      clearTimeout(commandFallbackTimer);
      // NO trailing carriage return: the app never runs a set-up command for
      // the user. The line sits on the prompt for them to read, edit or Enter.
      //
      // 'input-chunked', not sendInput: this is the one write with no trailing
      // \r that can be long, and Windows ConPTY silently truncates a single
      // write over ~600 chars — a truncated command would sit half-typed on the
      // prompt for the user to run. Ordinary typing and paste keep the single
      // unchunked write they have always had.
      const session = this.sessions.get(id);
      try { if (!this.handoffStopping.has(id)) session?.worker?.send({ type: 'input-chunked', data: command }); }
      catch { /* worker IPC already closed — the session is gone */ }
    };
    // Backstop for a shell that reads input before it writes anything: without
    // it the command would never be typed and the terminal would sit blank
    // forever with no hint of what the user was meant to run. Waiting is still
    // the rule; this only decides how long "waiting" lasts.
    // WHY started at launch, not here (review 2026-12-01): the phone's launch gate can hold the spawn back; a clock
    // started at creation could run out first and type the command into a worker with no terminal yet, losing it.
    let commandFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const startCommandFallback = () => {
      if (pendingCommand !== null && commandFallbackTimer === undefined) commandFallbackTimer = setTimeout(flushCommand, SessionManager.COMMAND_FALLBACK_MS);
    };

    worker.on('message', (msg: any) => {
      switch (msg.type) {
        case 'spawned': {
          const current = this.sessions.get(id);
          if (current) {
            current.ptyReady = true;
            if (current.pendingResize) {
              const size = current.pendingResize; current.pendingResize = undefined;
              this.resizeSession(id, size.cols, size.rows);
            }
          }
          break;
        }
        case 'size':
          // The worker changed the PTY size (a real resize or the repaint nudge) — in stream order with the data around it.
          // Keep our record of it and tell the computer's screen copy, so output made at that size is laid out at that size.
          this.ptySizes.set(id, { cols: msg.cols, rows: msg.rows });
          this.emit('pty-size', id, msg.cols, msg.rows);
          break;
        case 'data':
          this.emit('pty-output', id, msg.data, this.chunkNoter?.(id, msg.data) ?? null);
          // Type the command onto the prompt, exactly once.
          flushCommand();
          break;
        case 'exit':
          // A frame read while `settling` was sent BEFORE the worker died (frames are ordered); only one after a closed channel is refused.
          if (workerGone && !settling) return; // no proof from a frame after worker death
          clearTimeout(commandFallbackTimer);
          // WHY: only this message is emitted by the worker's PTY onExit callback.
          // A dead/disconnected worker alone cannot certify a final transcript.
          // WHY: a handoff stop is deliberate; its PTY's kill code must not
          // read as a crash in the renderer.
          const deliberate = this.handoffStops.get(id)?.worker === worker;
          if (deliberate) {
            this.handoffStops.get(id)?.finish({ status: 'stopped' });
            // WHY: worker.send's own callback only guarantees transport flush.
            // A parent receipt keeps the worker alive until this handler has
            // actually consumed the PTY exit frame, preventing exit-before-message.
            try { worker.send({ type: 'handoff-exit-received' }); }
            catch { /* proof was received; worker's bounded fallback will exit */ }
          }
          this.handoffStopping.delete(id);
          // WHY: a late PTY-exit frame still proves stop after an ordinary
          // destroy removed the manager entry; its early exit never does.
          this.emit('session-stopped', id);
          if (!this.sessions.has(id)) return;
          const exitingSession = this.sessions.get(id)!;
          exitingSession.info.status = 'destroyed';
          // WHY `stoppedAtExit`: if the process 'exit' event came first, the handoff entry is already gone, but a signal code from the
          // deliberately stopped PTY (e.g. 143) must still read as a clean stop, not as a crash.
          this.emit('session-exit', id, deliberate || stoppedAtExit ? 0 : msg.exitCode);
          // WHY (R-4): the registry runs right after the exit event on every exit path
          this.cleanup.closeSession(id);
          this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
          break;
      }
    });

    // Set while the worker's process has exited but its message channel may still hold unread frames (see 'exit' below).
    let settling = false;
    // Whether a handoff stop was in progress when the process 'exit' event arrived (the handoff entry is cleared at that moment).
    let stoppedAtExit = false;
    let channelClosed: (() => void) | null = null;
    worker.on('disconnect', () => {
      workerGone = true;
      this.handoffStops.get(id)?.finish({ status: 'unknown' });
      // Frames are delivered before 'disconnect', so by now any real exit message has been read.
      channelClosed?.();
    });

    worker.on('exit', () => {
      workerGone = true;
      // WHY (card #134, error inventory Backend row 4): reaching here with the session still listed means the worker died
      // WITHOUT first sending its own exit message (native crash, out-of-memory kill). That used to be reported as exit
      // code 0 = "finished normally", so an idle session's tab silently vanished. Only a handoff stop is a deliberate
      // end; anything else is reported as an unexpected exit so the chat says "Session ended unexpectedly".
      // WHY WAIT FOR THE CHANNEL (review of 9dbd8b927): on a NORMAL exit the worker sends {type:'exit'} and then quits, and
      // Node can deliver the process 'exit' event BEFORE this side has read that message (~2% of runs). Deciding at once
      // would show "ended unexpectedly" after a clean /exit. So the decision waits until the channel has closed (every
      // frame delivered before 'disconnect') or a short settle passes, and a real exit message that arrives meanwhile wins.
      const deliberateStop = this.handoffStops.has(id) || this.handoffStopping.has(id);
      stoppedAtExit = deliberateStop;
      this.handoffStops.get(id)?.finish({ status: 'unknown' });
      this.handoffStopping.delete(id);
      clearTimeout(commandFallbackTimer);
      if (!this.sessions.has(id)) return;
      settling = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const decide = () => {
        clearTimeout(timer); channelClosed = null; settling = false;
        if (!this.sessions.has(id)) return; // the real exit message arrived and was handled
        const exitingSession = this.sessions.get(id)!;
        exitingSession.info.status = 'destroyed';
        this.emit('session-exit', id, deliberateStop ? 0 : 1);
        // WHY (R-4): the registry runs right after the exit event on every exit path
        this.cleanup.closeSession(id);
        this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
      };
      channelClosed = decide;
      timer = setTimeout(decide, EXIT_SETTLE_MS);
      (timer as { unref?: () => void }).unref?.(); // never keep the app alive for this (some environments' timers have no unref)
      if (!worker.connected) decide(); // channel already closed: nothing more can arrive
    });

    // Tell the worker to spawn the CLI, passing our session ID
    // so hook events can be correlated back to this session.
    // Wrapped in try/catch because send() throws synchronously if
    // the spawn failed (IPC channel never opened), which happens
    // before the async 'error' event fires.
    const launch = (attachment?: { args: string[]; env: Record<string, string> } | null) => {
      if (!this.sessions.has(id) || workerGone || this.handoffStopping.has(id)) { this.controlOptions.claudeControls?.closeSession(id); return; }
      session.controlPreparing = false;
      session.controlsAttached = !!attachment;
      try {
        worker.send({
          type: 'spawn', command: isShell ? shellCommand : 'claude',
          args: attachment ? [...args, ...attachment.args] : args,
          cwd: resolvedCwd, ...spawnSize,
          // Shells must not inherit either hook identity or a mod-control secret.
          sessionId: isShell ? '' : id, pipeName: isShell ? '' : this.pipeName,
          ...(attachment ? { controlEnv: attachment.env } : {}),
        });
        // WHY: from here the worker may start a live terminal at any moment, even before 'spawned' comes back.
        session.spawnSent = true;
        startCommandFallback();
      } catch {
        // The existing error callback handles failed workers; never report an input receipt meanwhile.
        if (preparingControls) this.destroySession(id);
      }
    };
    const start = () => {
      if (preparingControls) {
        // WHY asynchronous: staging and version discovery must not block every window;
        // createSession still claims ownership synchronously, while input is gated until spawned.
        this.controlSupport ??= (this.controlOptions.detectClaudeMods ?? detectClaudeMods)().catch(() => false); // benign: unknown support means the terminal-controls path, as before
        void this.controlSupport.then(async (supported) => {
          if (!this.sessions.has(id) || workerGone || this.handoffStopping.has(id)) return;
          const attachment = supported ? await this.controlOptions.claudeControls!.prepare(id) : null;
          launch(attachment);
        }).catch((error) => {
          log('WARN', 'SessionManager', 'Direct Claude controls unavailable; retaining terminal controls', { error: String(error) });
          this.controlOptions.claudeControls?.closeSession(id);
          launch(null);
        });
      } else launch();
    };
    // A gate's failure is logged by whoever set it; the program starts either way, as it did when the chores were awaited.
    if (gate) void gate.catch(() => {}).then(start); else start(); // benign: failure is logged by the gate's owner; start runs either way

    return info;
  }

  /** Stop a Claude Code writer for handoff. Only the captured worker's PTY onExit
   * message proves shutdown; ordinary destroySession's boolean does not. */
  stopSessionForHandoff(id: string): Promise<HandoffStopResult> {
    const pending = this.handoffStops.get(id);
    if (pending) return pending.promise;
    const session = this.sessions.get(id);
    if (!session?.worker || session.info.provider !== 'claude') {
      return Promise.resolve({ status: 'unknown' });
    }
    const worker = session.worker;
    // WHY (mesh move rebuild, step 3): an earlier ask timed out and the program is still not proven gone. Asking again FORCES it; a chat is handed to another device only after the exit is proven.
    const force = this.handoffStopping.has(id);
    if (!session.spawnSent) {
      // WHY: 'spawn' was never sent (launch gate or control prepare still pending), so no terminal exists and the
      // worker will never report an exit. Waiting would only time out as 'unknown' and wrongly block the
      // conversation. launch() skips once the session is gone, so no writer can appear later.
      this.destroySession(id);
      this.emit('session-stopped', id);
      return Promise.resolve({ status: 'stopped' });
    }
    // WHY: fence inputs synchronously before asking the worker to kill. A timeout
    // leaves the fence in place until a genuine exit/ordinary teardown, not a
    // writable session whose shutdown status is still unknown.
    this.handoffStopping.add(id);
    let finish!: (result: HandoffStopResult) => void;
    const promise = new Promise<HandoffStopResult>((resolve) => {
      const timer = setTimeout(() => finish({ status: 'unknown' }), SessionManager.HANDOFF_STOP_TIMEOUT_MS);
      finish = (result) => {
        if (this.handoffStops.get(id)?.promise !== promise) return;
        clearTimeout(timer);
        this.handoffStops.delete(id);
        resolve(result);
      };
    });
    this.handoffStops.set(id, { worker, promise, finish });
    try {
      worker.send({ type: 'stop-for-handoff', ...(force ? { force: true } : {}) }, (error) => {
        if (error) finish({ status: 'unknown' });
      });
    } catch {
      finish({ status: 'unknown' });
    }
    return promise;
  }

  destroySession(id: string): boolean {
    this.handoffStops.get(id)?.finish({ status: 'unknown' });
    this.handoffStopping.delete(id);
    const session = this.sessions.get(id);
    if (!session) return false;
    session.info.status = 'destroyed';
    this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
    // Uniform teardown: native sessions (no worker) still emit session-exit so
    // downstream cleanup (window release, remote broadcast) runs identically.
    this.emit('session-exit', id, 0);
    // WHY (R-4): the registry runs right after the exit event on every exit path
    this.cleanup.closeSession(id);
    if (session.worker) {
      try {
        session.worker.send({ type: 'kill' });
        session.worker.disconnect();
      } catch {
        // Worker IPC already closed (e.g., process crashed or exited)
      }
    }
    return true;
  }

  /** A typed line that starts a different Claude Code conversation (a new id): /clear (also /reset, /new), /resume (also /continue) and /branch (also /fork). This is only the FIRST line of defence (a paste, Ctrl-U or arrow edits can get past a line check); endTalkOnlyDiverged is the backstop. Used only for talk-only chats. */
  static isTalkOnlyBlockedLine(line: string): boolean { return /^\s*\/(clear|reset|new|resume|continue|branch|fork)(\s|$)/i.test(line); }

  /** Only explicit chat controls use this route; arbitrary terminal bytes remain raw. */
  async control(id: string, request: ClaudeControlRequest): Promise<ClaudeControlResult> {
    const session = this.sessions.get(id);
    if (!session || this.handoffStopping.has(id)) return { status: 'rejected', message: 'This conversation is not running.' };
    if (session.info.provider !== 'claude') return { status: 'unavailable' };
    // WHY rejected, not unavailable (reviewer item 2): "unavailable" tells the screen to type the line into the terminal itself, which is the very thing refused. The screen's existing "did not go through" notice answers a rejection.
    if (session.talkOnly && (request.kind === 'command' ? request.command === 'clear' : request.kind === 'send-text' && SessionManager.isTalkOnlyBlockedLine(request.text))) return { status: 'rejected', message: 'This command is not available in this chat.' };
    if (session.controlPreparing || session.ptyReady === false) return { status: 'rejected', message: 'This conversation is still starting. Try again when it is ready.' };
    if (!session.controlsAttached || !this.controlOptions.claudeControls) return { status: 'unavailable' };
    try { return await this.controlOptions.claudeControls.execute(id, request); }
    catch { return { status: 'unknown', message: 'Claude did not confirm this action. Check the conversation before trying again.' }; }
  }

  /** True for a talk-only Claude Code session. */
  isTalkOnly(id: string): boolean { return !!this.sessions.get(id)?.talkOnly; }

  /**
   * BACKSTOP (reviewer round 5): Claude Code reported a NEW conversation id for a talk-only chat (a /clear, /resume or /branch that got past the typed-line check). Its rows would be filed under the scratch folder and never reach another
   * device, so the session is ended the way a crashed one is (exit code 1 → the app's own "session ended" notice), never left running.
   */
  endTalkOnlyDiverged(id: string): void {
    const session = this.sessions.get(id);
    if (!session?.talkOnly) return;
    log('WARN', 'SessionManager', 'ended a talk-only chat: Claude Code started a new conversation id', { sessionId: id });
    session.info.status = 'destroyed';
    this.emit('session-exit', id, 1);
    this.cleanup.closeSession(id);
    this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
    try { session.worker?.send({ type: 'kill' }); session.worker?.disconnect(); } catch (cause) { log('WARN', 'SessionManager', 'talk-only worker already gone', { error: String(cause) }); }
  }

  /** True when this chat is a talk-only chat (the queue refuses /clear and a typed /clear or /resume for it, like control() and sendInput()). */
  talkOnlyBlocks(id: string, text?: string): boolean {
    const s = this.sessions.get(id);
    return !!s?.talkOnly && (text === undefined || SessionManager.isTalkOnlyBlockedLine(text));
  }

  isControlReady(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session?.controlsAttached && session.ptyReady === true && !!this.controlOptions.claudeControls?.isReady(id);
  }

  /** Queue transport's private worker door. IPC send alone is never native acceptance or a successful Enter. */
  queueWorkerCommand(id: string, command: QueueWorkerCommand): Promise<{ status: string }> {
    const session = this.sessions.get(id); const worker = session?.worker;
    if (!worker || session?.info.provider !== 'claude' || session.ptyReady === false || this.handoffStopping.has(id) || this.queueWorkerCalls >= 64) return Promise.resolve({ status: 'blocked' });
    const requestId = randomUUID(); this.queueWorkerCalls++;
    return new Promise(resolve => {
      let settled = false;
      const finish = (status: string) => {
        if (settled) return; settled = true; clearTimeout(timer); this.queueWorkerCalls--;
        worker.off('message', receive); worker.off('exit', gone); worker.off('disconnect', gone); worker.off('error', gone);
        resolve({ status });
      };
      const gone = () => finish('unknown');
      const receive = (msg: any) => {
        if (msg.type === 'queue-worker-result' && msg.requestId === requestId && msg.attemptId === command.attemptId
          && ['owned', 'entered', 'released', 'revoked', 'blocked', 'stale', 'unknown'].includes(msg.status)) finish(msg.status);
      };
      // WHY bounded and unknown: losing a worker reply must never authorize automatic Enter replay.
      const timer = setTimeout(gone, 12000);
      worker.on('message', receive); worker.on('exit', gone); worker.on('disconnect', gone); worker.on('error', gone);
      try { worker.send({ ...command, requestId }); } catch { gone(); }
    });
  }

  sendInput(id: string, text: string): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker || session.ptyReady === false || this.handoffStopping.has(id)) return false; // no receipt before PTY spawn
    let data = text;
    if (session.talkOnly) {
      // WHY (reviewer item 2): the same two commands typed straight into the terminal. Keep the line being typed; when Enter arrives on a blocked line, wipe the line (Ctrl-U) instead of sending Enter.
      const parts = text.split('\r');
      for (let i = 0; i < parts.length; i++) {
        let line = session.typedLine ?? '';
        for (const ch of parts[i]) { if (ch === '\x7f') line = line.slice(0, -1); else if (ch >= ' ') line += ch; }
        if (i < parts.length - 1) { // an Enter ended this line
          session.typedLine = '';
          if (SessionManager.isTalkOnlyBlockedLine(line)) { data = '\x15'; break; }
        } else session.typedLine = line.slice(-200);
      }
    }
    try { session.worker.send({ type: 'input', data }); } catch { return false; }
    return true;
  }

  resizeSession(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker) return false;
    if (session.ptyReady === false) { session.pendingResize = { cols, rows }; return false; } // native sessions have no PTY
    try { session.worker.send({ type: 'resize', cols, rows }); } catch { return false; }
    // WHY no ptySizes.set here: the worker reports every size change in stream order ('size' below) and is the ONE authority. Setting it at
    // request time ran before the PTY had resized and before old-size output had drained, and made the screen copy wobble when a request
    // landed mid repaint-nudge. A session with no worker (native) has no PTY and no screen copy, so there is nothing to keep in step.
    return true;
  }

  /**
   * The terminal finished parsing `chars` characters of this session's output: tell the PTY worker so
   * it can lift its brake. WHY here and not in the worker's own bookkeeping: only the renderer knows
   * when xterm has actually consumed the text — that is the whole point of flow control (the old
   * pipeline forwarded everything instantly and xterm silently discarded the overflow).
   * Fire-and-forget; a session with no worker (native) or a closed channel is simply a no-op.
   */
  ackOutput(id: string, chars: number): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker) return false;
    try { session.worker.send({ type: 'ack', n: chars }); } catch { return false; }
    return true;
  }

  /**
   * Ask the program to repaint its whole screen: the PTY worker nudges the PTY size (one column narrower, then back).
   * The single owner of that nudge — main's router (a cut pre-mount buffer) and the renderer (a cut hidden-window
   * backlog, via session:terminal-repaint) both come here, so overlapping requests and real resizes (a phone's
   * included) are arbitrated in one place. Not on Windows (the worker skips it: ConPTY re-emits its buffer).
   */
  bounceSize(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker) return false;
    try { session.worker.send({ type: 'bounce' }); } catch { return false; }
    return true;
  }

  /** Claude Code ran its first hook for this session: its startup dialogs are behind it. */
  markStarted(id: string): void {
    const s = this.sessions.get(id);
    if (s?.info.awaitingStart) delete s.info.awaitingStart;
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map(s => s.info);
  }

  // Optional per-session hold for broadcastReloadPlugins. Wired to
  // HookRelay.hasPendingPermission in main.ts: while a permission /
  // AskUserQuestion request is pending, the session's TUI shows a live Ink
  // select menu, and typing "/reload-plugins\r" into it would press Enter on
  // the highlighted option — silently answering the prompt (2026-07-09
  // stray-Enter fix). Returns true when the session must NOT receive input.
  private reloadPluginsGate: ((sessionId: string) => boolean) | null = null;

  setReloadPluginsGate(gate: (sessionId: string) => boolean): void {
    this.reloadPluginsGate = gate;
  }

  /** How long a shell session waits for its first output before typing the
   *  command anyway. Measured (test-engine/probe-shell-command.mjs): fish, the
   *  slowest of the three shells here, produces its first frame in ~50 ms even
   *  when it then blocks on a terminal query, so this only fires for a shell
   *  that writes nothing at all. */
  private static readonly COMMAND_FALLBACK_MS = 3000;

  private static readonly RELOAD_RETRY_MS = 5000;
  private static readonly RELOAD_MAX_RETRIES = 24; // ~2 minutes of deferral

  /**
   * Send `/reload-plugins` to every active session after a short delay.
   * The delay gives Claude Code time to (a) flush its cached plugin state
   * and (b) be ready for input at the prompt. Firing immediately after an
   * install races with both and the reload silently no-ops.
   *
   * Sessions the gate reports blocked are retried every RELOAD_RETRY_MS for
   * up to RELOAD_MAX_RETRIES (so the reload still lands once the user answers
   * the prompt), then dropped — a missed reload is recoverable (next install
   * or a manual /reload-plugins), an auto-answered prompt is not.
   */
  broadcastReloadPlugins(delayMs: number = 1500): void {
    setTimeout(() => {
      for (const s of this.listSessions()) {
        // Only Claude Code understands /reload-plugins. A shell session has a
        // real PTY, so without this guard the literal text "/reload-plugins"
        // plus an Enter would be typed into — and RUN by — the user's shell.
        if (s.status === 'active' && s.provider !== 'shell') this.sendReloadWhenClear(s.id, 0);
      }
    }, delayMs);
  }

  /** Per session: a pop-up holds the keyboard (see setInputBlocked). Absent = not blocked. */
  private inputBlocked = new Set<string>();

  /** The computer's own screen verdict (main/session-screens.ts, reading shared/cc-input-focus.ts): a Claude Code pop-up no hook reported holds this
   *  session's keyboard. Its automated writes ask this as well as the hook gate. (Master's version had the window report this over a channel;
   *  main reads every terminal itself now, so nothing reports it.) */
  setInputBlocked(id: string, blocked: boolean): void {
    if (blocked && this.sessions.has(id)) this.inputBlocked.add(id);
    else this.inputBlocked.delete(id);
  }

  private sendReloadWhenClear(id: string, attempt: number): void {
    const session = this.sessions.get(id);
    if (!session || session.info.status !== 'active') return;
    // WHY the screen verdict too (2026-09-30 review F1): the hook gate only
    // knows reported asks; "/reload-plugins\r" typed into an unreported
    // pop-up (auto-mode setup offer, compaction menu) would answer it.
    if (this.reloadPluginsGate?.(id) || this.inputBlocked.has(id)) {
      if (attempt >= SessionManager.RELOAD_MAX_RETRIES) return;
      setTimeout(
        () => this.sendReloadWhenClear(id, attempt + 1),
        SessionManager.RELOAD_RETRY_MS,
      );
      return;
    }
    this.sendInput(id, '/reload-plugins\r');
  }

  getSession(id: string): SessionInfo | undefined {
    return this.sessions.get(id)?.info;
  }

  /** True when this id belongs to a live session — HookRelay's ownership gate:
   *  an ask for any other id is handed straight back to Claude Code (hook-relay.ts). */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The conversation this session was launched to resume, if any (see
   *  ManagedSession.resumedConversation). */
  resumedConversationOf(id: string): string | undefined {
    return this.sessions.get(id)?.resumedConversation;
  }

  /** True once the app has started quitting (destroyAll ran): closing pipes and queues that are already gone is then expected. */
  isShuttingDown(): boolean { return this.#quitting; }

  destroyAll(): void {
    this.#quitting = true;
    for (const [id] of this.sessions) {
      this.destroySession(id);
    }
    void this.controlOptions.claudeControls?.close().catch((error) => {
      log('WARN', 'SessionManager', 'Direct Claude control listener did not close cleanly', { error: String(error) });
    });
  }
}
