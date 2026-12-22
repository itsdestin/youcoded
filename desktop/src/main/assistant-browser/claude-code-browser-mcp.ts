// The Browser tools for CLAUDE CODE sessions (spec §2 "Claude Code sessions").
//
// Claude Code runs the real `claude` CLI, which only learns tools through MCP.
// This file (1) runs a small local server in main that relays each tool call
// to the Browser worker through the SAME BrowserClient native sessions use,
// and (2) writes a dependency-free stdio MCP script + config that Claude Code
// spawns per session via `--mcp-config` (the SendUserLink / doc-comments
// pattern). The script advertises the tools from browser-tool-specs.ts
// (generated JSON Schema — never hand-copied) and forwards calls.
//
// WHY one deploy per app run, written at startup (not per session): the
// session-start path is synchronous and the main-process ratchet bans new
// blocking file writes (performance rule 1). The files are static for the run;
// a session that starts before they're ready simply starts without the Browser
// (logged), exactly like a failed SendUserLink deploy.
//
// Identity: every request carries the app's run token (a secret in the 0600
// config, never on argv) AND the desktop session id Claude Code inherited
// (CLAUDE_DESKTOP_SESSION_ID, set by pty-worker.js). Main accepts the call only
// for a live Claude Code session. An Antigravity chat never gets the run token:
// it has its own (issueChatToken), good for that one chat until it closes,
// because Antigravity keeps what it is given in its saved chats. A command the session's own Bash runs could
// read both — it is the same session, under the same Browser asks, so it gains
// nothing a model in that session lacks.
//
// Socket: Unix → a private 0700 directory ($XDG_RUNTIME_DIR/youcoded or
// /tmp/yc-<uid>), short enough for macOS's 104-byte socket path limit; Windows
// → a per-process named pipe. Token compared with timingSafeEqual.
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
  // WHY a random server id per run (doc-comments precedent, in deployRelay): the composed tool names mcp__<id>__Browser* can't be
  // pre-declared by a repository's own .mcp.json to borrow this server's pre-approval.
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

/** The servers with the Browser's run token replaced by one for this chat alone. Without a way to make one the Browser is left out:
 *  the run token opens every Claude Code chat's Browser and must never leave Claude Code's own config. */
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
