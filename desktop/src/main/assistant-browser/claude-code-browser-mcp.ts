// The Browser tools for Claude Code sessions: a local server in main relaying each call to the same
// BrowserClient, plus the stdio MCP script and config each session gets (../mcp-socket-relay.ts).
// Deployed once per app run, not per session: session start is synchronous and may not add blocking
// writes. A session starting before it is ready goes without the Browser.
// Identity: each request carries the run token (0600 config, never argv) and the desktop session id, and
// is accepted only for a live Claude Code session. An Antigravity chat gets its own token, never the run
// token, because it saves what it is given. The session's own Bash could read both, gaining nothing.
// Socket: a private 0700 directory, short enough for macOS's 104-byte limit; a named pipe on Windows.
import * as fs from 'fs';
import { BROWSER_MCP_INSTRUCTIONS, browserToolsAsMcp } from './browser-tool-specs';
import type { RunResult } from './browser-tool-runners';
import {
  RelayCore, buildRelayScript, deployRelay, relaySocketPathFor, type RelayAttachment, type RelayReply,
} from '../mcp-socket-relay';
import type { ToolServerConfig } from '../agy/tool-files';

export type { RelayAttachment };
export const BROWSER_MCP_DIR = 'claude-code-browser-mcp';
// WHY the script, socket server and deploy moved to ../mcp-socket-relay.ts (card 267 task 5): the media relay is built on the same
// code. Everything Browser-specific (names, wording, the tool list, how a call runs) is still decided here, unchanged.
const ENV_PREFIX = 'YOUCODED_BROWSER';
const ENV_TOKEN = `${ENV_PREFIX}_TOKEN`; // the name deployRelay gives the run token
const BROWSER_NAMES = { socketTag: 'br', pipeTag: 'browser', label: 'Browser' } as const;

export const BROWSER_RELAY_JS = buildRelayScript({
  envPrefix: ENV_PREFIX,
  serverName: 'youcoded-browser',
  header: "YouCoded's Browser MCP server (claude-code-browser-mcp.ts).",
  unavailableText: 'The browser is only available inside the YouCoded app.',
});

export interface RelayServerOptions {
  /** Run a Browser tool for a conversation (BrowserClient.callTool). */
  callTool: (sessionId: string, tool: string, args: unknown, opts: { signal: AbortSignal; vision: boolean }) => Promise<RunResult>;
  /** Is this a live Claude Code session of this app? */
  isClaudeSession: (sessionId: string) => boolean;
  log?: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => void;
  platform?: NodeJS.Platform;
  /** Test seam: where the Unix socket directory goes. */
  socketDir?: string;
}

/** A short, private socket path (Unix) or a per-process pipe name (Windows). */
export function relaySocketPath(platform: NodeJS.Platform, socketDir?: string): Promise<string> {
  return relaySocketPathFor(BROWSER_NAMES, platform, socketDir);
}

export class BrowserRelayServer extends RelayCore {
  constructor(o: RelayServerOptions) {
    super({
      ...BROWSER_NAMES,
      isClaudeSession: o.isClaudeSession, log: o.log, platform: o.platform, socketDir: o.socketDir,
      refusedSessionText: 'The browser is only available to conversations running in this YouCoded window.',
      failedText: (m) => `The browser tool failed: ${m}`,
      handle: async (c): Promise<RelayReply> => {
        const r = await o.callTool(c.sessionId, c.tool, c.args, { signal: c.signal, vision: true });
        let image: { data: string; mimeType: string } | undefined;
        if (r.imagePath) {
          try { image = { data: (await fs.promises.readFile(r.imagePath)).toString('base64'), mimeType: 'image/jpeg' }; } catch { /* reported below */ } // benign: the failure is reported to Claude on the next line (no image attached)
        }
        return { text: r.text, ...(r.isError ? { isError: true } : {}), ...(image ? { image } : {}) };
      },
    });
  }
}

/** Write the relay script, tool list and config for this app run. Returns what session-manager attaches to each Claude Code session. */
export function deployBrowserRelay(baseDir: string, nodePath: string, socketPath: string, token: string): Promise<RelayAttachment> {
  // A random server id per run, so a repository's .mcp.json cannot borrow this server's pre-approval.
  return deployRelay({
    baseDir, dirName: BROWSER_MCP_DIR, idPrefix: 'youcoded-browser', scriptName: 'browser-mcp.cjs', script: BROWSER_RELAY_JS,
    envPrefix: ENV_PREFIX, nodePath, socketPath, token, tools: browserToolsAsMcp(), instructions: BROWSER_MCP_INSTRUCTIONS,
  });
}

// ── this app run's attachment (set once at startup by main.ts) ──────────────

let attachment: RelayAttachment | null = null;

export function setBrowserRelayAttachment(a: RelayAttachment | null): void { attachment = a; }

/** What session-manager attaches to a new Claude Code session, or null when the
 *  relay isn't ready (that session starts without the Browser). */
export function browserRelayAttachment(): RelayAttachment | null { return attachment; }

/** Replaces the run token with one for this chat alone, or leaves the Browser out: the run token opens
 *  every chat's Browser and must not leave Claude Code's config. */
export function withOwnBrowserToken(servers: Record<string, ToolServerConfig>, sessionId: string): { servers: Record<string, ToolServerConfig>; release: () => void } {
  const relay = attachment;
  const browser = relay && servers[relay.serverId];
  if (!relay || !browser) return { servers, release: () => undefined };
  if (!relay.chatTokens) {
    const { [relay.serverId]: _left, ...rest } = servers;
    return { servers: rest, release: () => undefined };
  }
  const { chatTokens } = relay;
  const token = chatTokens.issueChatToken(sessionId);
  return {
    servers: { ...servers, [relay.serverId]: { ...browser, env: { ...browser.env, [ENV_TOKEN]: token } } },
    release: () => chatTokens.revokeChatToken(sessionId, token),
  };
}
