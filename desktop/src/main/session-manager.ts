import { claudeBox } from './claude-box';
import { hostOs } from './headless/host-bridge';
import { spawn, execFile, ChildProcess } from 'child_process';
import type { ToolServerConfig } from './agy/tool-files';
import type { ClaudeControlBridge } from './claude-control-bridge';
import type { QueueWorkerCommand } from './claude-queue-transport';
import type { ClaudeControlRequest, ClaudeControlResult } from '../shared/claude-control-types';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { app } from 'electron';
import { SessionInfo, SessionProvider } from '../shared/types';
import { PROVIDER_CAPS, isClaudeCode, providerOrLegacyClaude } from '../shared/session-capabilities';
import type { ModelBinding } from '../shared/provider-types';
import { EventEmitter } from 'events';
import { log } from './logger';
import { testCopyFolderRefusal } from './test-copy';
import { ownScopePrefix } from './own-scope';
import { withoutInheritedSession } from './inherited-session-env';
import { SessionCleanup, type CleanupFn } from './session-cleanup';
import { NEW_SESSION } from '../shared/session-title';
import { terminalProgram } from './terminal-programs';
import { claudeStartMode, userDefaultMode, projectDefaultMode, refreshUserDefaultMode, refreshProjectDefaultMode, appendedSystemPrompt, refreshUserSystemPrompt } from './claude-start-mode';
import { talkOnlySettingsPath, talkOnlySignInEnv } from './talk-only-settings';
import { deployClaudeCodeLinkMcp } from './claude-code-mcp';
import { deployClaudeCodeDocCommentsMcp } from './claude-code-doc-comments-mcp';
import { browserRelayAttachment } from './assistant-browser/claude-code-browser-mcp';
import { mediaRelayAttachment } from './media/claude-code-media-mcp';
import { deployClaudeCodePagesMcp, personalPagesRoot } from './claude-code-pages-mcp';

// Optional — which may not be installed; fall back to bare command name
let whichSync: ((cmd: string) => string) | null = null;
try { const w = require('which'); whichSync = w.sync; } catch { /* noop */ }

/** What attachAppTools set up for one chat. `servers` holds the chat's secrets: never log it, never send it to a window. */
export interface AppToolAttachment {
  /** For Claude Code: the config files. */
  mcpConfigPaths: string[];
  /** For Antigravity: what those files hold. Not read back: the link tool's file is rewritten as each chat opens. */
  servers: Record<string, ToolServerConfig>;
  /** Tools that never need a permission card, as Claude Code names them (`mcp__<server>__<tool>`). */
  allowedToolNames: string[];
  /** What the assistant is told about these tools in its main instructions. */
  appendPrompt?: string;
  /** This chat's own document-comments server name; absent when that server could not be set up. */
  docCommentsServerId?: string;
}

export interface CreateSessionOpts {
  name: string;
  cwd: string;
  skipPermissions: boolean;
  cols?: number;
  rows?: number;
  /** A chat put back at launch: its tab's place (SessionInfo.launchPlace). */
  launchPlace?: number;
  /** Resume a previous session by its Claude Code session ID */
  resumeSessionId?: string;
  model?: string;
  /** A permission mode the chat brought from another device, already capped (carried-start.ts); set only by the start path in ipc-handlers.ts, never read from a caller. */
  startMode?: string;
  /** On a resume: the person set the Skip permissions switch for THIS resume, so it beats the chat's own last mode (carried-start.ts). Absent = `skipPermissions` is only a default. */
  skipPermissionsChosen?: boolean;
  /** This chat's own effort level and the settings file that starts it with its own Fast mode (chat-modes.ts launchModesOf, launch-fast-settings.ts); set only by the start path in ipc-handlers.ts, never read from a caller. */
  /** A NEW Claude Code or Antigravity chat's conversation id, chosen by the app (before Claude Code reports it; to keep an unused chat's id when it moves); set only by the start path in ipc-handlers.ts. */
  conversationId?: string;
  launchEffort?: string;
  launchFastSettings?: string;
  /** The same Fast value as a boolean, for a talk-only chat (it carries it in its own settings file: two `--settings` do not combine). */
  launchFast?: boolean;
  /** Which CLI backend to launch — defaults to 'claude' */
  provider?: SessionProvider;
  /** Native-runtime model binding (provider='native' only). Required for a
   *  fresh native session; on resume the binding comes from the stored header. */
  binding?: ModelBinding;
  /** Native harness preset ('assistant', 'coder' or the person's own), fresh create only; on resume it comes from the header. */
  preset?: string;
  /** The page this chat is the assistant for (pages-finish step 3). Echoed on SessionInfo so a window adds the
   *  chat without switching to it. */
  pageId?: string;
  /** Claude Code only: extra instructions for the model (`--append-system-prompt`), the page's opening note.
   *  Set by main from `pageId`, never taken from a caller. */
  appendSystemPrompt?: string;
  /** Optional text to prefill into the input bar after the session is selected.
   *  Forwarded into SessionInfo so the renderer can pick it up on session-created. */
  initialInput?: string;
  /** provider='antigravity': the first-use notice was accepted on the starting screen (rides on the start so it cannot get lost). */
  agyNoticeAccepted?: boolean;
  /** provider='antigravity' resume only: the thinking level chosen on the unopened chat's chip (AgyManager.resume applies and saves it). */
  effort?: string;
  /** provider='shell': proof of prepareRunInTerminal(). A module-private Symbol, so a JSON payload cannot forge it. */
  shellToken?: symbol;
  /** provider='shell': typed onto the prompt, never run (no carriage return), after the PTY's first output. */
  initialCommand?: string;
  /** provider='shell', from the new-chat form: the id of the program to start in it (terminal-programs.ts). */
  startWith?: string;
  /** provider='shell': typed AND run after the first output. Set only by prepareTerminalSession(). */
  startCommand?: string;
  /** Set ONLY by the Mesh's start path (mesh-move-host.ts). The project folder MUST exist: a missing one throws here instead of the silent $HOME
   *  fallback below, which would resume the chat in the wrong place (or, for a native chat, start a fresh empty one under the same id). */
  meshStart?: boolean;
  /** Talk-only (design 5.4): the chat's project is on another device. `cwd` is a scratch folder; `transcriptCwd` is the project path the chat's file is
   *  filed under (Claude Code finds a conversation by id in every project folder, so the file stays where the mesh placed it and new rows go to it). */
  talkOnly?: { transcriptCwd: string | null };
  /** Text added to the assistant's instructions for this one start (talk-only and "files are back" notes; mesh/talk-only-words.ts). Never written into the chat. */
  contextNote?: string;
  /** Claude Code only: added to the conversation once, where this resume happens (hook-scripts/relay.js). */
  startNote?: string;
  /** Folders Claude Code may read without asking, for this one start (a chat's attached files). Set by the app's start path only. */
  readDirs?: string[];
}

/** The user's own shell for provider 'shell'; PowerShell on Windows, which has no $SHELL. */
export function resolveShellCommand(): string {
  if (process.platform === 'win32') return 'powershell.exe';
  return process.env.SHELL || '/bin/sh';
}

/** 'fish' from '/usr/bin/fish': what the session strip and header show. */
export function shellDisplayName(command: string): string {
  return path.basename(command).replace(/\.(exe|cmd|bat)$/i, '');
}

// createSession demands this for every shell session, so no other creation path can skip the validator.
const RUN_IN_TERMINAL_TOKEN = Symbol('run-in-terminal');

// Never typed onto a prompt. TAB too: completion can rewrite the line.
const CONTROL_CHARS = /[\r\n\t\x00-\x08\x0b-\x1f\x7f]/;
const CONTROL_CHAR_NAMES: Record<string, string> = {
  '\r': 'a carriage return',
  '\n': 'a line feed',
  '\t': 'a tab',
};

/**
 * Resolve the shell for "Run in terminal" and THROW on anything that would submit the line: both CR and LF
 * run it without the user pressing Enter. `;`, `&&`, `|`, `$( )`, quotes and non-ASCII are allowed.
 */
export function prepareRunInTerminal(command: unknown): { shell: string; command: string; shellToken: symbol } {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Run in terminal was given no command to type.');
  }
  const found = CONTROL_CHARS.exec(command);
  if (found) {
    const ch = found[0];
    const name = CONTROL_CHAR_NAMES[ch] ?? `a control character (U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')})`;
    // Position in characters from 1, not UTF-16 offset (emoji).
    const position = [...command.slice(0, found.index)].length + 1;
    throw new Error(
      `Run in terminal refused this command: it contains ${name} at character ${position}, ` +
      `which would run it without you pressing Enter. Copy the command instead.`
    );
  }
  return { shell: existingShell('Run in terminal'), command, shellToken: RUN_IN_TERMINAL_TOKEN };
}

function existingShell(asker: string): string {
  const shell = resolveShellCommand();
  // A missing $SHELL would otherwise fail asynchronously with no error shown. Absolute paths only:
  // Windows resolves bare 'powershell.exe' through PATH.
  if (path.isAbsolute(shell) && !fs.existsSync(shell)) {
    throw new Error(`${asker} could not start a terminal: your shell (${shell}) does not exist on this computer.`);
  }
  return shell;
}

/**
 * The new-chat form's Terminal: the same bare shell, optionally starting one known program. Deliberately apart from
 * prepareRunInTerminal (which never presses Enter). The answer is built from scratch, so nothing else the screen
 * sent (a command, a resume id) reaches the shell.
 */
export async function prepareTerminalSession(asked: Pick<CreateSessionOpts, 'cwd' | 'cols' | 'rows' | 'startWith'>): Promise<CreateSessionOpts> {
  const shell = existingShell('Terminal');
  const program = asked.startWith ? await terminalProgram(asked.startWith) : null;
  return {
    name: program?.name ?? shellDisplayName(shell), cwd: asked.cwd, cols: asked.cols, rows: asked.rows,
    skipPermissions: false, provider: 'shell', shellToken: RUN_IN_TERMINAL_TOKEN,
    ...(program ? { startCommand: program.command } : {}),
  };
}

type ClaudeControls = Pick<ClaudeControlBridge, 'prepare' | 'execute' | 'isReady' | 'closeSession' | 'close' | 'on'>;
interface SessionManagerOptions {
  claudeControls?: ClaudeControls;
  detectClaudeMods?: () => Promise<boolean>;
  /** Phone only: folder for Claude Code's messaging socket, one socket per session. Without the explicit path
   *  Claude Code rejects Android's system-owned /data and turns cross-session messaging off. */
  claudeMessagingSocketDir?: string;
}

/** The mod APIs the controls and queue need arrived in 2.1.300. Newer releases are accepted: nothing says they lost them. */
export function supportsClaudeControlVersion(value: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(value.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major !== 2 ? major > 2 : minor !== 1 ? minor > 1 : patch >= 300;
}

/** A write to a pipe the other end has closed (EPIPE, or its twin ERR_STREAM_DESTROYED). */
function isClosedPipe(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 'EPIPE' || e?.code === 'ERR_STREAM_DESTROYED' || /EPIPE/.test(String(e?.message ?? ''));
}

function detectClaudeMods(): Promise<boolean> {
  if (process.env.YOUCODED_CC_MODS === '0') return Promise.resolve(false);
  // In the box the control channel (a local web address of this backend) is out of Claude Code's reach, so it is
  // not attached there and the terminal-controls path is used, as on an older Claude Code.
  if (claudeBox()) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    execFile('claude', ['--version'], { timeout: 5000, maxBuffer: 4096, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      // A failed check (a timeout at a busy boot) is not an answer; rejecting keeps it from being cached.
      if (error) reject(error); else resolve(supportsClaudeControlVersion(stdout));
    });
  });
}

/** Narrower than this a lent width is ignored: Claude Code's menus stop being readable. */
const MIN_LENT_COLS = 40;
/** Entering (`h`) or leaving (`l`) the alternate screen. */
// eslint-disable-next-line no-control-regex
const ALTERNATE_SCREEN = /\x1b\[\?(?:1049|1047|47)([hl])/g;

interface ManagedSession {
  info: SessionInfo;
  /** Undefined on the unchanged legacy/shell path; false while an enabled bridge launch awaits PTY spawn. */
  ptyReady?: boolean;
  controlPreparing?: boolean;
  /** True once 'spawn' went to the worker; before that no terminal can exist. */
  spawnSent?: boolean;
  controlsAttached?: boolean;
  /** WHY (reviewer item 2): a talk-only chat refuses /clear and /resume (Claude Code would take a new conversation id and file it under the scratch folder, where no other device ever sees it). */
  talkOnly?: boolean;
  /** The line being typed straight into the terminal of a talk-only chat (see sendInput). */
  typedLine?: string;
  pendingResize?: { cols: number; rows: number; visit?: boolean };
  /** The size this computer's window or a Remote access visitor asked for last: what a lent width goes back to. */
  wantSize?: { cols: number; rows: number };
  /** A Remote access visitor's size, while it is the one set last. `wantSize` stays the window's own. */
  visit?: { cols: number; rows: number };
  /** The visit is over but its size stays until somebody here looks (endVisit). */
  visitOver?: boolean;
  /** The width a device watching the chat still wants; a size set here or by a visitor ends the wish. */
  wantsWidth?: number;
  /** The PTY is narrowed for it now. */
  widthLent?: boolean;
  /** The program is drawing full screen (the terminal's alternate screen), and the last bytes seen, for a split code. */
  fullScreen?: boolean;
  screenTail?: string;
  // Native sessions have no worker: guard every `session.worker.X`.
  worker?: ChildProcess;
  /** Conversation a `--resume` launch asked for: the only record until the first hook, so a second resume
   *  does not open a second tab. */
  resumedConversation?: string;
}

export type HandoffStopResult = { status: 'stopped' } | { status: 'unknown' };

/** How long after a worker's process exits we wait for its channel to close before calling the exit unexpected. */
const EXIT_SETTLE_MS = 500;

const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The note goes to the start hook in a private file the hook removes. A note that cannot be written is not given. */
function writeStartNote(note: string): string {
  try {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-start-')), 'note');
    fs.writeFileSync(file, note, { mode: 0o600 });
    return file;
  } catch (cause) { log('WARN', 'SessionManager', 'could not hand a chat its start note', { error: String(cause) }); return ''; }
}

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
  // Per-chat tidy-ups, run on EVERY way a chat ends.
  readonly cleanup = new SessionCleanup();

  /** Run `fn` when chat `id` ends. Returns an un-register function. */
  onSessionClose(id: string, fn: CleanupFn): () => void { return this.cleanup.register(id, fn); }

  constructor(options: SessionManagerOptions = {}) {
    super();
    this.controlOptions = options;
    void refreshUserDefaultMode(); // learn the person's own default mode before the first session starts
    void refreshUserSystemPrompt();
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

  /** The phone opens its door before start-up chores finish. Claude Code reads settings and hook scripts at
   *  start and the hook pipe name is final only then, so programs wait for this gate. */
  private launchGate: Promise<unknown> | null = null;
  setLaunchGate(gate: Promise<unknown>): void {
    this.launchGate = gate;
    void gate.catch(() => {}).finally(() => { if (this.launchGate === gate) this.launchGate = null; }); // benign: the gate's owner logs its own failures; this only forgets the gate
  }

  /**
   * Numbers every terminal chunk in the session record (set by the core, so it works with remote access off).
   * The {epoch, offset} rides the `pty-output` event as its third argument.
   */
  private chunkNoter: ((sessionId: string, data: string) => { epoch: string; offset: number } | null) | null = null;
  setChunkNoter(fn: ((sessionId: string, data: string) => { epoch: string; offset: number } | null) | null): void { this.chunkNoter = fn; }

  /** Current PTY size per session, so a headless copy wraps text at the same width. */
  private readonly ptySizes = new Map<string, { cols: number; rows: number }>();
  getPtySize(id: string): { cols: number; rows: number } | null { return this.ptySizes.get(id) ?? null; }

  /** Read the folder's default permission mode before a start (claude-start-mode.ts). Never throws. */
  async primeStartMode(cwd: string | undefined): Promise<void> { await Promise.all([refreshProjectDefaultMode(cwd), refreshUserSystemPrompt()]); }

  /** Before a Claude Code chat: install it if missing, or throw the sentence to show. */
  async ensureClaudeCode(): Promise<void> {
    const { claudeRefusal } = await import('./prerequisite-installer'); // loaded here: the installer is heavy and rarely needed
    const refusal = await claudeRefusal();
    if (refusal) throw new Error(refusal);
  }

  createSession(opts: CreateSessionOpts): SessionInfo {
    // A chat id can come from a paired device: it is named on a program's command line and in file paths.
    for (const chatId of [opts.resumeSessionId, opts.conversationId]) if (chatId && !SAFE_CHAT_ID.test(chatId)) throw new Error('unsafe-chat-id');
    // Every door mints sessions here, some with no name, and an undefined name crashes the header.
    if (typeof opts.name !== 'string' || opts.name.trim() === '') opts = { ...opts, name: NEW_SESSION };
    // An ABSENT provider means legacy Claude Code; an unknown string must throw, not launch `claude`.
    const provider: SessionProvider = providerOrLegacyClaude(opts.provider);
    // A non-launchable provider must never fall through to the Claude worker.
    if (!PROVIDER_CAPS[provider].launchable) {
      throw new Error(`SessionManager: the ${provider} provider cannot start a session yet.`);
    }
    // Resolve CWD: home only when no folder was asked for (or for a terminal). At home the assistant would work, unasked,
    // over every file the person has, without the project's instructions, possibly with Skip permissions on.
    const cwdExists = !!opts.cwd && fs.existsSync(opts.cwd);
    // A built-in or Antigravity resume goes on: ipc-handlers finds the saved folder afterwards. Claude Code's does not.
    if ((opts.meshStart || opts.talkOnly) && !cwdExists) throw new Error('mesh-start-folder-missing');
    if (!cwdExists && opts.cwd && provider !== 'shell' && (!opts.resumeSessionId || provider === 'claude')) {
      throw new Error(`That folder is no longer there: ${opts.cwd}`);
    }
    // Such a resume with a missing cwd starts at $HOME until then: log it.
    if (!cwdExists && opts.cwd && opts.resumeSessionId) {
      log('WARN', 'SessionManager', 'resume cwd does not exist — falling back to home; resume may open the wrong project', {
        resumeSessionId: opts.resumeSessionId, cwd: opts.cwd,
      });
    }
    // WHY (talk-only engine): a chat the Mesh starts must never run in $HOME. The mesh checks the folder before it asks, so a miss here means it vanished
    // in between; refuse loudly and let the chat stay where it is.
    const resolvedCwd = cwdExists ? opts.cwd! : os.homedir();
    const outside = testCopyFolderRefusal(resolvedCwd);
    if (outside) throw new Error(outside);

    // Native: no PTY worker; ipc-handlers starts the HarnessSession after this returns. On resume the id
    // must equal the resumed id.
    if (provider === 'native') {
      // On resume the binding comes from the stored header.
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
        // Fresh create only. session:created is sent before create/resume resolves, so the renderer takes the
        // resolved id from SESSION_CREATE's return value.
        ...(opts.preset && !opts.resumeSessionId ? { harnessId: opts.preset } : {}),
        ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
        ...(opts.talkOnly?.transcriptCwd ? { projectNotHere: opts.talkOnly.transcriptCwd } : {}),
      };
      this.sessions.set(nativeId, { info: nativeInfo });
      this.emit('session-created', nativeInfo);
      return nativeInfo;
    }

    // Antigravity: no PTY worker; AgyManager starts the chat. The resumed id IS the session id, so history,
    // search and Resume keep one identity.
    if (provider === 'antigravity') {
      const agyInfo: SessionInfo = {
        id: opts.resumeSessionId || opts.conversationId || randomUUID(),
        name: opts.name,
        cwd: resolvedCwd,
        permissionMode: 'normal',
        skipPermissions: false,
        status: 'active',
        createdAt: Date.now(),
        provider: 'antigravity',
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
      };
      this.sessions.set(agyInfo.id, { info: agyInfo });
      this.emit('session-created', agyInfo);
      return agyInfo;
    }

    // A new provider must add its own arm above, not inherit the PTY path.
    if (provider !== 'claude' && provider !== 'shell') {
      throw new Error(`SessionManager: no PTY launch path for provider ${provider}.`);
    }
    const id = randomUUID();

    // A shell session is the plain terminal: no args, no hook pipe, no session id for hooks.
    const isShell = provider === 'shell';
    // On an iPhone, Claude Code runs in "the box" (claude-box.ts). Null on every computer and on Android.
    const box = isShell ? null : claudeBox();
    // Only through prepareRunInTerminal(), or a remote payload could open an unchecked shell.
    if (isShell && opts.shellToken !== RUN_IN_TERMINAL_TOKEN) {
      throw new Error('SessionManager: a shell session must be created through prepareRunInTerminal().');
    }
    const shellCommand = isShell ? resolveShellCommand() : '';

    // System Node, not Electron (ABI mismatch with node-pty). Resolved early: the MCP config names it too.
    let nodePath = 'node';
    try { if (whichSync) nodePath = whichSync('node'); } catch { /* use bare 'node' */ }

    const args: string[] = [];
    // The mode Claude Code is told to start in, and so what the badge shows at once (claude-start-mode.ts).
    // WHY (2026-12-21): a chat-only start (project not on this device) never skips permissions, whatever the chat, the caller or a settings file says; its mode is named so none of those decides it.
    if (opts.talkOnly) opts = { ...opts, skipPermissions: false, startMode: 'normal' };
    const startMode = claudeStartMode(!!opts.skipPermissions, projectDefaultMode(resolvedCwd) ?? userDefaultMode(), opts.startMode);
    void refreshUserDefaultMode(); void refreshProjectDefaultMode(resolvedCwd); void refreshUserSystemPrompt(); // for the next session (claude-start-mode.ts)
    if (!isShell) {
      args.push(...startMode.args);
      if (opts.resumeSessionId) {
        args.push('--resume', opts.resumeSessionId);
      } else if (opts.conversationId) {
        args.push('--session-id', opts.conversationId);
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
      // Short name: socket paths cap near 108 chars. Not in the box, which cannot see the phone's temp folder.
      if (this.controlOptions.claudeMessagingSocketDir && !box) {
        args.push('--messaging-socket-path', path.join(this.controlOptions.claudeMessagingSocketDir, `ccmsg-${id.slice(0, 8)}.sock`));
      }
      // --mcp-config and --allowedTools are variadic: pass each ONCE, since a repeated flag may replace the
      // earlier one. SendUserLink goes first (starting-and-closing-chats.test.ts reads the first value).
      const { mcpConfigPaths, allowedToolNames, appendPrompt } = this.attachAppTools(id, resolvedCwd, nodePath, !!opts.talkOnly);
      // Media making: the money card is the only ask. Not in attachAppTools, which Antigravity shares.
      // WHY not for a talk-only chat (Mesh): media making writes files on this device.
      const mediaRelay = opts.talkOnly ? null : mediaRelayAttachment();
      if (mediaRelay) { mcpConfigPaths.push(mediaRelay.configPath); allowedToolNames.push(...mediaRelay.allowedTools); }
      // Not in the box: these helpers need this backend's Node and a local socket. The prompt goes only
      // with the tool it names.
      // The page's opening note (pages-finish step 3) travels in the SAME flag: Claude Code keeps only the LAST
      // --append-system-prompt, so a second one silently dropped the note (measured on 2.1.356).
      // CC-coupled (docs/cc-dependencies.md). Instructions, not a message, so the chat starts empty.
      // WHY `--system-prompt-snapshot off` with the Mesh note (probed on 2.1.341): by default Claude Code records the instructions on a conversation's first
      // request and reuses that record on every resume, ignoring a different `--append-system-prompt`, so the "files are elsewhere" / "files are back" notes
      // never reached the model. `off` only affects the starts that carry a note.
      if (opts.contextNote) args.push('--system-prompt-snapshot', 'off');
      const appended = appendedSystemPrompt(opts.appendSystemPrompt, box ? undefined : appendPrompt, opts.contextNote);
      if (appended) args.push('--append-system-prompt', appended);
      if (mcpConfigPaths.length && !box) args.push('--mcp-config', ...mcpConfigPaths);
      // WHY a Read rule and not --add-dir: that makes a folder a place the chat may also edit. `Read(//…)` is an absolute path (C:\x is //c/x); nothing is written to anyone's settings.
      // WHY only plain names: a ( ) [ ] * in a path means something in Claude Code's rules. Anything else not seen to work gets no rule, and the chat is asked as before.
      for (const dir of (opts.readDirs ?? []).filter((d) => /^(?:[A-Za-z]:)?[A-Za-z0-9 ._/\\-]+$/.test(d))) allowedToolNames.push(`Read(/${dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)}/**)`);
      if (allowedToolNames.length) args.push('--allowedTools', ...allowedToolNames);
      // The doc-comments queue starts and stops in ipc-handlers.ts, not here (its watcher would leak in tests).
    }

    // node-pty runs in a system-Node child with an IPC channel (fork() would use Electron's ABI). Packaged
    // builds unpack pty-worker.js from asar so node can read it.
    let workerPath = path.join(__dirname, 'pty-worker.js');
    if (app.isPackaged) {
      const unpackedPath = workerPath.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
      if (fs.existsSync(unpackedPath)) {
        workerPath = unpackedPath;
      } else {
        log('ERROR', 'SessionManager', 'Unpacked worker not found, using asar path', { path: unpackedPath });
      }
    }
    // A box session's worker is a thread running this same pty-worker.js (ios/runtime/box/).
    const worker = box ? box.startWorker(id) as ChildProcess : spawn(nodePath, [workerPath], {
      // The worker passes its environment on: strip another session's identity. A talk-only chat also gets the person's own sign-in.
      env: { ...withoutInheritedSession(process.env), ...(opts.talkOnly ? talkOnlySignInEnv() : {}) },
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
      // Omit the key when undefined.
      ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
      // Labels this session in the strip and header.
      ...(isShell ? { shellName: shellDisplayName(shellCommand) } : {}),
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts.talkOnly?.transcriptCwd ? { projectNotHere: opts.talkOnly.transcriptCwd } : {}),
      // Until the first hook it is on startup dialogs (SessionInfo.awaitingStart).
      ...(provider === 'claude' ? { awaitingStart: true } : {}),
    };

    const preparingControls = !isShell && !!this.controlOptions.claudeControls;
    const gate = this.launchGate; // see setLaunchGate
    const session: ManagedSession = { info, worker, ...(preparingControls ? { ptyReady: false, controlPreparing: true } : gate ? { ptyReady: false } : {}), ...(opts.resumeSessionId ? { resumedConversation: opts.resumeSessionId } : {}), ...(opts.talkOnly ? { talkOnly: true } : {}) };
    this.sessions.set(id, session);
    // Set size BEFORE session-created: observers build a screen reader at once.
    const spawnSize = { cols: opts.cols || 80, rows: opts.rows || 24 };
    this.ptySizes.set(id, spawnSize);
    this.emit('session-created', info);

    // An unhandled 'error' event would crash the main process.
    let workerGone = false;
    worker.on('error', (err) => {
      workerGone = true;
      this.handoffStops.get(id)?.finish({ status: 'unknown' });
      this.handoffStopping.delete(id);
      // WHY (shutdown noise): destroyAll() closes each worker's pipe on purpose, and a write to it then fails with EPIPE. That is the app quitting, not a spawn failure, so it is one quiet line;
      // the same error at any other time (or any other error while quitting) is still an ERROR.
      if (this.#quitting && isClosedPipe(err)) log('INFO', 'SessionManager', 'Worker pipe closed during shutdown (expected)', { sessionId: id });
      else log('ERROR', 'SessionManager', 'Worker spawn failed', { sessionId: id, error: String(err) });
      this.endSession(id, 1);
    });

    // Drain stderr to avoid backpressure.
    worker.stderr?.on('data', (chunk: Buffer) => {
      log('ERROR', 'SessionManager', 'Worker stderr', { sessionId: id, output: chunk.toString() });
    });

    // Typed only after the shell's FIRST OUTPUT: input sent during startup can be swallowed.
    // Measured by test-engine/probe-shell-command.mjs.
    // Only a startCommand carries a carriage return (the person picked a program to start).
    let pendingCommand: string | null = !isShell ? null
      : opts.startCommand ? `${opts.startCommand}\r` : opts.initialCommand || null;
    const flushCommand = () => {
      if (pendingCommand === null) return;
      const command = pendingCommand;
      pendingCommand = null;
      clearTimeout(commandFallbackTimer);
      // Run in terminal adds NO carriage return: the user decides. 'input-chunked' because ConPTY truncates a single
      // write over ~600 chars.
      const session = this.sessions.get(id);
      try { if (!this.handoffStopping.has(id)) session?.worker?.send({ type: 'input-chunked', data: command }); }
      catch { /* worker IPC already closed — the session is gone */ }
    };
    // Backstop for a shell that writes nothing. Started at launch, not creation: the launch gate could let
    // it fire before a terminal exists and lose the command.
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
              this.resizeSession(id, size.cols, size.rows, size.visit);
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
          this.noteScreenMode(id, msg.data);
          // Type the command onto the prompt, exactly once.
          flushCommand();
          break;
        case 'exit':
          // A frame read while `settling` was sent before the worker died; only one after channel close is refused.
          if (workerGone && !settling) return; // no proof from a frame after worker death
          clearTimeout(commandFallbackTimer);
          // Only the worker's PTY onExit sends this; a dead worker alone proves nothing. A deliberate handoff
          // stop must not read as a crash.
          const deliberate = this.handoffStops.get(id)?.worker === worker;
          if (deliberate) {
            this.handoffStops.get(id)?.finish({ status: 'stopped' });
            // send() only guarantees flush; the receipt keeps the worker alive until this frame is consumed.
            try { worker.send({ type: 'handoff-exit-received' }); }
            catch { /* proof was received; worker's bounded fallback will exit */ }
          }
          this.handoffStopping.delete(id);
          // A late exit frame still proves stop after destroy removed the entry.
          this.emit('session-stopped', id);
          // `stoppedAtExit` covers process 'exit' arriving first: a stopped PTY's signal code is not a crash.
          this.endSession(id, deliberate || stoppedAtExit ? 0 : msg.exitCode);
          break;
      }
    });

    // Process exited but the channel may still hold unread frames.
    let settling = false;
    // A handoff stop was in progress at process 'exit'.
    let stoppedAtExit = false;
    let channelClosed: (() => void) | null = null;
    worker.on('disconnect', () => {
      workerGone = true;
      this.handoffStops.get(id)?.finish({ status: 'unknown' });
      // Frames arrive before 'disconnect'.
      channelClosed?.();
    });

    worker.on('exit', () => {
      workerGone = true;
      // Still listed means the worker died without sending its exit message: unexpected, unless a handoff stop.
      // But process 'exit' can beat that message, so wait for the channel to close (or a short settle).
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
        this.endSession(id, deliberateStop ? 0 : 1); // no-op if the real exit message was already handled
      };
      channelClosed = decide;
      timer = setTimeout(decide, EXIT_SETTLE_MS);
      (timer as { unref?: () => void }).unref?.(); // never keep the app alive for this (some environments' timers have no unref)
      if (!worker.connected) decide(); // channel already closed: nothing more can arrive
    });

    // Spawn the CLI. send() throws synchronously if the IPC channel never opened, hence try/catch.
    const launch = (attachment?: { args: string[]; env: Record<string, string> } | null) => {
      if (!this.sessions.has(id) || workerGone || this.handoffStopping.has(id)) { this.controlOptions.claudeControls?.closeSession(id); return; }
      session.controlPreparing = false;
      session.controlsAttached = !!attachment;
      try {
        worker.send({
          type: 'spawn', command: isShell ? shellCommand : 'claude',
          args: attachment ? [...args, ...attachment.args] : args,
          cwd: resolvedCwd, ...spawnSize,
          // Shells get neither hook identity nor a mod-control secret.
          sessionId: isShell ? '' : id, pipeName: isShell ? '' : this.pipeName,
          scope: ownScopePrefix(),
          ...(opts.startNote && !isShell ? { startNoteFile: writeStartNote(opts.startNote) } : {}),
          ...(attachment ? { controlEnv: attachment.env } : {}),
        });
        // From here a live terminal can start even before 'spawned' returns.
        session.spawnSent = true;
        startCommandFallback();
      } catch {
        // Failed workers are handled by 'error'; never report an input receipt meanwhile.
        if (preparingControls) this.destroySession(id);
      }
    };
    const start = () => {
      if (preparingControls) {
        // Async so version discovery does not block; input is gated until spawned.
        this.controlSupport ??= (this.controlOptions.detectClaudeMods ?? detectClaudeMods)()
          .catch(() => { this.controlSupport = undefined; return false; }); // benign: terminal controls for this session; the next one asks again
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
    // Start either way, as when the chores were awaited.
    if (gate) void gate.catch(() => {}).then(start); else start(); // benign: failure is logged by the gate's owner; start runs either way

    return info;
  }

  /** Stop a Claude Code writer for handoff. Only the worker's PTY onExit proves shutdown. */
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
      // No terminal exists yet and no exit will ever be reported; launch() skips a removed session.
      this.destroySession(id);
      this.emit('session-stopped', id);
      return Promise.resolve({ status: 'stopped' });
    }
    // Fence input before the kill; a timeout leaves the fence until a real exit or teardown.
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

  /**
   * Set up YouCoded's own tools for one chat (links, document comments, Pages, Browser). Each is best-effort.
   * Shared by Claude Code (CLI flags) and Antigravity (agy/app-tools.ts).
   */
  attachAppTools(id: string, resolvedCwd: string, nodePath: string, talkOnly = false): AppToolAttachment {
    let docCommentsServerId: string | undefined;
    const mcpConfigPaths: string[] = [];
    const allowedToolNames: string[] = [];
    const servers: Record<string, ToolServerConfig> = {};
    let appendPrompt: string | undefined;
    // SendUserLink (claude-code-mcp.ts). Best-effort: a --mcp-config path that does not exist would stop
    // the whole session starting.
    try {
      const link = deployClaudeCodeLinkMcp(app.getPath('userData'), nodePath);
      mcpConfigPaths.push(link.configPath);
      Object.assign(servers, link.servers);
      appendPrompt = link.appendPrompt;
      allowedToolNames.push(...link.args.slice(link.args.indexOf('--allowedTools') + 1));
    } catch (err) {
      log('WARN', 'SessionManager', 'SendUserLink MCP deploy failed — this session starts without the link tool', { error: String(err) });
    }
    // Document-comment tools. Only the read is pre-approved (claude-code-doc-comments-mcp.ts explains the
    // rest). `resolvedCwd` is the one trusted root, never model-supplied.
    // WHY the three app tool servers below are skipped for a talk-only chat (Mesh): they read and write files in the folder (document comments, page data) or
    // drive a browser; the decided behaviour is no files and no commands on this device. Only SendUserLink (shows the person a link) stays.
    if (!talkOnly) try {
      const docComments = deployClaudeCodeDocCommentsMcp(app.getPath('userData'), nodePath, resolvedCwd);
      mcpConfigPaths.push(docComments.configPath);
      Object.assign(servers, docComments.servers);
      allowedToolNames.push(...docComments.allowedTools);
      // PRIVATE event, never forwarded to a renderer: `token` authenticates this session's requests and
      // `serverId` identifies its tool calls for auto-approval.
      docCommentsServerId = docComments.serverId;
      this.emit('doc-comments-mcp-attached', id, resolvedCwd, docComments.token, docComments.serverId, docComments.deployDir);
    } catch (err) {
      log('WARN', 'SessionManager', 'doc-comments MCP deploy failed — this session starts without comment tools', { error: String(err) });
    }
    // Page data: UpdatePageData is deliberately not pre-approved.
    if (!talkOnly) try {
      // No page tools on an iPhone: Pages are not offered there.
      const pages = hostOs() === 'ios' ? null : deployClaudeCodePagesMcp(app.getPath('userData'), nodePath, [personalPagesRoot() ?? '', resolvedCwd ? path.join(resolvedCwd, 'Pages') : '']);
      if (pages) { mcpConfigPaths.push(pages.configPath); Object.assign(servers, pages.servers); allowedToolNames.push(...pages.allowedTools); }
    } catch (err) {
      log('WARN', 'SessionManager', 'pages MCP deploy failed — this session starts without page-data tools', { error: String(err) });
    }
    // Browser tools are all pre-approved: the Browser asks with its own card. Null until startup finished.
    const browserRelay = talkOnly ? null : browserRelayAttachment();
    if (browserRelay) { mcpConfigPaths.push(browserRelay.configPath); Object.assign(servers, browserRelay.servers); allowedToolNames.push(...browserRelay.allowedTools); }
    return { mcpConfigPaths, servers, allowedToolNames, ...(appendPrompt ? { appendPrompt } : {}), ...(docCommentsServerId ? { docCommentsServerId } : {}) };
  }

  /** The one way a session ends; no-op if gone. Removed BEFORE 'session-exit' so no listener sees it open. */
  private endSession(id: string, exitCode: number): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.info.status = 'destroyed';
    this.sessions.delete(id); this.ptySizes.delete(id); this.inputBlocked.delete(id);
    this.emit('session-exit', id, exitCode, session.info.provider);
    this.cleanup.closeSession(id);
  }

  destroySession(id: string): boolean {
    this.handoffStops.get(id)?.finish({ status: 'unknown' });
    this.handoffStopping.delete(id);
    const session = this.sessions.get(id);
    if (!session) return false;
    // WHY said first: the app ending a program is not the program ending itself (trust-declined.ts).
    this.emit('session-destroying', id);
    // Native sessions (no worker) also emit session-exit.
    this.endSession(id, 0);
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

  resizeSession(id: string, cols: number, rows: number, visit = false): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker) return false;
    if (session.ptyReady === false) { session.pendingResize = { cols, rows, visit }; return false; } // native sessions have no PTY
    // Whoever sets a size takes the width back from a watching device (last one wins, as with Remote access).
    const over = session.visitOver;
    session.visitOver = false;
    // A visitor back at the size still in place: nothing to send (Windows redraws even for the same size).
    if (visit && over && session.visit?.cols === cols && session.visit.rows === rows) return true;
    // Before the first visit, the size now is the one to go back to when no window has set one.
    if (visit) { session.wantSize ??= this.ptySizes.get(id); session.visit = { cols, rows }; }
    else { session.wantSize = { cols, rows }; session.visit = undefined; this.emit('own-resize', id); }
    session.widthLent = false; session.wantsWidth = undefined;
    try { session.worker.send({ type: 'resize', cols, rows }); } catch { return false; }
    // No ptySizes.set here: the worker's 'size' message is the one authority, in stream order with the data.
    return true;
  }

  /**
   * A paired device looking at this terminal from a narrow screen wants `cols`; null gives the width back. Only the width
   * changes, never wider than the window's or visitor's own. WHY not resizeSession: that records a size to go back to.
   */
  lendWidth(id: string, cols: number | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.wantsWidth = cols !== null && Number.isInteger(cols) && cols >= MIN_LENT_COLS ? cols : undefined;
    // Given back whatever the program draws like by now: left narrow, the computer's window would never set it again.
    if (cols === null) this.sendWidth(id, session, undefined); else this.fitWanted(id, session);
  }

  /**
   * The last visitor stopped looking: back to the window's own size. WHY not yet for Claude Code outside full screen:
   * each new width prints its history again, so a sleeping phone would pile up repeats. It waits for a look here.
   */
  endVisit(id: string, looked = false): void {
    const session = this.sessions.get(id);
    if (!session?.visit) return;
    session.visitOver = !looked && session.info.provider === 'claude' && !session.fullScreen;
    if (session.visitOver) return;
    session.visit = undefined; session.widthLent = true;   // so it is sent even with no width to lend
    this.sendWidth(id, session, session.fullScreen ? session.wantsWidth : undefined);
  }

  /** A window's word that somebody is looking at `id`: a size still waiting for that goes back. */
  terminalLooked(id: string): void {
    if (this.sessions.get(id)?.visitOver) this.endVisit(id, true);
  }

  /** WHY only full screen: there a new width redraws one screen. Outside it Claude Code prints its history again, doubling it. */
  private fitWanted(id: string, session: ManagedSession): void {
    if (session.fullScreen) this.sendWidth(id, session, session.wantsWidth);
  }

  private sendWidth(id: string, session: ManagedSession, cols: number | undefined): void {
    if (!session.worker || session.ptyReady === false) return;
    const own = session.visit ?? session.wantSize ?? this.ptySizes.get(id);
    if (!own) return;
    const narrow = cols !== undefined && cols < own.cols;
    if (!narrow && !session.widthLent) return;
    if (!session.visit) session.wantSize = own;
    session.widthLent = narrow;
    try { session.worker.send({ type: 'resize', cols: narrow ? cols : own.cols, rows: own.rows }); } catch { /* benign: worker gone, so is its terminal */ }
  }

  /** Follows the alternate screen from the program's own output; entering it fits a width still wanted. Leaving resizes nothing. */
  private noteScreenMode(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const seen = (session.screenTail ?? '') + data;
    session.screenTail = seen.slice(-7);
    let full = session.fullScreen ?? false;
    for (const m of seen.matchAll(ALTERNATE_SCREEN)) full = m[1] === 'h';
    if (full === (session.fullScreen ?? false)) return;
    session.fullScreen = full;
    this.fitWanted(id, session);
  }

  /** xterm consumed `chars` of output: lift the PTY worker's brake. Only the renderer knows when. */
  ackOutput(id: string, chars: number): boolean {
    const session = this.sessions.get(id);
    if (!session || !session.worker) return false;
    try { session.worker.send({ type: 'ack', n: chars }); } catch { return false; }
    return true;
  }

  /**
   * Ask the program to repaint by nudging the PTY size. All callers come here so it is arbitrated with real
   * resizes in one place (the worker skips Windows).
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

  // Holds broadcastReloadPlugins while an ask is pending: "/reload-plugins\r" would press Enter on the
  // highlighted option. True = no input.
  private reloadPluginsGate: ((sessionId: string) => boolean) | null = null;

  setReloadPluginsGate(gate: (sessionId: string) => boolean): void {
    this.reloadPluginsGate = gate;
  }

  /** Fallback wait before typing a shell command; only fires for a shell that writes nothing. */
  private static readonly COMMAND_FALLBACK_MS = 3000;

  private static readonly RELOAD_RETRY_MS = 5000;
  private static readonly RELOAD_MAX_RETRIES = 24; // ~2 minutes of deferral

  /**
   * Send `/reload-plugins` to every active session after a delay (sent at once it silently no-ops).
   * Blocked sessions are retried, then dropped: a missed reload is recoverable, an auto-answered prompt is not.
   */
  broadcastReloadPlugins(delayMs: number = 1500): void {
    setTimeout(() => {
      for (const s of this.listSessions()) {
        // Claude Code only: a shell would RUN the text.
        if (s.status === 'active' && isClaudeCode(s.provider)) this.sendReloadWhenClear(s.id, 0);
      }
    }, delayMs);
  }

  /** Per session: a pop-up holds the keyboard (see setInputBlocked). Absent = not blocked. */
  private inputBlocked = new Set<string>();

  /** An unreported Claude Code pop-up holds the keyboard (main/session-screens.ts). */
  setInputBlocked(id: string, blocked: boolean): void {
    if (blocked && this.sessions.has(id)) this.inputBlocked.add(id);
    else this.inputBlocked.delete(id);
  }

  private sendReloadWhenClear(id: string, attempt: number): void {
    const session = this.sessions.get(id);
    if (!session || session.info.status !== 'active') return;
    // Both: the hook gate only knows reported asks.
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

  /** HookRelay's ownership gate: an ask for any other id goes back to Claude Code. */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The conversation this session was launched to resume, if any. */
  resumedConversationOf(id: string): string | undefined {
    return this.sessions.get(id)?.resumedConversation;
  }

  /** True once the app has started quitting (destroyAll ran): closing pipes and queues that are already gone is then expected. */
  isShuttingDown(): boolean { return this.#quitting; }

  /** Sessions ended because their window closed: the program stops, the chat does not. A device watching one is told nothing, as at a quit, and keeps its tab. */
  readonly keptOpen = new Set<string>();
  // WHY forgotten at once ('session-exit' is heard before destroySession returns): a reopened chat can get the same id, and closing that one must be said
  endForWindowClose(id: string): boolean { this.keptOpen.add(id); try { return this.destroySession(id); } finally { this.keptOpen.delete(id); } }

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
