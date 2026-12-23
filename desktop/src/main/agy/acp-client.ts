import path from 'node:path';
import { resolveCommand as resolveOnPath } from '../prerequisite-installer';
import { AcpStdioClient, type AcpAgentRequest, type AcpExit, type AcpNotification } from '../acp/stdio-client';
import { isInheritedSessionVar } from '../inherited-session-env';
import { agyFolderMissing } from '../../shared/agy-errors';
import type { AgyGroupRecorder } from './orphan-groups';
import {
  AgyProcessError,
  type AcpContentBlock, type AcpInitializeResult, type AcpMcpServer, type AcpPromptResult,
  type AcpSessionSetup,
} from './acp-types';

export { AcpRpcError, AgyProcessError } from './acp-types';

// WHY the whole environment minus a short list: agy runs the person's commands (git over SSH, Android/Java builds need their
// variables), and its sign-in opens the browser with `xdg-open`, which needs the desktop's (without KDE_SESSION_VERSION it
// silently opens nothing on Plasma 6).

// Would make agy use another account than the signed-in subscription. GOOGLE_APPLICATION_CREDENTIALS and GOOGLE_CLOUD_PROJECT
// stay: they belong to the person's own cloud tools.
const OTHER_SIGN_IN = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_GEMINI_BASE_URL',
  // Would send the chat to another server.
  'CLOUD_CODE_URL',
]);
// The app's private channels and another chat's identity (else agy reports into a stranger's chat). ANTIGRAVITY_* is inherited
// when the app is started from inside an Antigravity chat.
const APP_PRIVATE_PREFIX = ['YOUCODED_', 'CLAUDE_DESKTOP_', 'CLAUDE_CODE_MESSAGING_', 'ANTIGRAVITY_'];

/** The app's env minus the above, plus `extra` (which may set a YOUCODED_ variable on purpose). */
export function buildAgyEnv(parent: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const never = (name: string) => isInheritedSessionVar(name) || OTHER_SIGN_IN.has(name.toUpperCase());
  const inheritedOnly = (name: string) => APP_PRIVATE_PREFIX.some((p) => name.toUpperCase().startsWith(p));
  for (const [name, value] of Object.entries(parent)) if (value !== undefined && !never(name) && !inheritedOnly(name)) out[name] = value;
  for (const [name, value] of Object.entries(extra)) if (value !== undefined && !never(name)) out[name] = value;
  return out;
}

export interface AgyClientOptions {
  /** Path to `agy`. Tests run a fake. */
  binaryPath?: string;
  /** Bare program name to full path. Skipped when `binaryPath` is absolute. */
  resolveCommand?: (command: string) => string;
  /** Arguments after the program. Default `['acp']`. */
  args?: string[];
  cwd: string;
  /** EXTRA variables for the child, added to the app's own environment (see buildAgyEnv). */
  env?: Record<string, string | undefined>;
  /** Env passed on, before buildAgyEnv filters it. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Bytes of stderr kept (newest). Default 16 KiB. */
  stderrLimit?: number;
  /** Longest single protocol line accepted. A longer one is dropped with a protocol-error. Default 32 MiB. */
  maxLineBytes?: number;
  /** After close() ends stdin, how long the program may take to exit before it is killed. Default 2000 ms. */
  closeGraceMs?: number;
  /** Startup calls only; a prompt never times out. */
  handshakeTimeoutMs?: number;
  /** Crash backstop: told the child's process group at spawn and when it ends (see orphan-groups.ts). Absent = none. */
  groups?: AgyGroupRecorder;
}

export type AgyNotification = AcpNotification;
export type AgyAgentRequest = AcpAgentRequest;
export type AgyExit = AcpExit;

/**
 * The shared ACP client, speaking to ONE `agy acp` process per chat. It only speaks the documented protocol and
 * never touches agy's credentials or files (Terms §6).
 */
export class AgyAcpClient extends AcpStdioClient {
  constructor(options: AgyClientOptions) {
    // A bare 'agy' fails on Windows when it is a .cmd shim.
    const requested = options.binaryPath ?? 'agy';
    super({
      name: 'agy',
      program: path.isAbsolute(requested) ? requested : (options.resolveCommand ?? resolveOnPath)(requested),
      args: options.args ?? ['acp'],
      cwd: options.cwd,
      env: buildAgyEnv(options.parentEnv ?? process.env, options.env),
      stderrLimit: options.stderrLimit, maxLineBytes: options.maxLineBytes, closeGraceMs: options.closeGraceMs,
      handshakeTimeoutMs: options.handshakeTimeoutMs, groups: options.groups,
      makeError: (message, kind, stderr, exit) => new AgyProcessError(message, kind, stderr, exit),
      folderMissingMessage: agyFolderMissing,
    });
  }

  // No fs or terminal: agy runs its own tools in its own sandbox. `auth.terminal` false = browser sign-in only.
  // Without `elicitation.form` agy's question tool never asks; no `url`, so it sends no link forms.
  initialize(): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'youcoded', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, elicitation: { form: {} } },
    }, this.handshakeTimeoutMs);
  }

  /** agy opens the browser; resolves when sign-in finishes. */
  authenticate(methodId = 'oauth-personal'): Promise<unknown> { return this.request('authenticate', { methodId }); }
  /** Signs agy out for every program on this computer. */
  logout(): Promise<unknown> { return this.request('logout', {}, this.handshakeTimeoutMs); }

  newSession(cwd: string, systemPromptAppend?: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> {
    // Carries context into a new conversation; the spec's `systemPrompt` field is accepted and silently ignored.
    const meta = systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {};
    return this.request<AcpSessionSetup>('session/new', { cwd, mcpServers, ...meta }, this.handshakeTimeoutMs);
  }
  /** configId 'model' takes a FAMILY id, 'thought_level' a level. A rejected value is a JSON-RPC error in agy's words. */
  setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions?: unknown[] }> {
    return this.request('session/set_config_option', { sessionId, configId, value }, this.handshakeTimeoutMs);
  }
  /** Resolves when the turn ENDS; a second call mid-turn steers the running turn. */
  prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> { return this.request<AcpPromptResult>('session/prompt', { sessionId, prompt }); }
  /** The pending prompt then resolves `cancelled`. */
  cancel(sessionId: string): boolean { return this.notify('session/cancel', { sessionId }); }
  /** Re-attach with no replay. */
  resume(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { return this.request<AcpSessionSetup>('session/resume', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Re-attach and replay the conversation as chunk notifications. */
  load(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { return this.request<AcpSessionSetup>('session/load', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Only conversations made through the CLI/ACP. */
  list(cwd: string): Promise<{ sessions?: Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }> }> { return this.request('session/list', { cwd }, this.handshakeTimeoutMs); }
  closeSession(sessionId: string): Promise<unknown> { return this.request('session/close', { sessionId }); }
}
