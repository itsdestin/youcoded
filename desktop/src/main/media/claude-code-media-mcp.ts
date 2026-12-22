// The media tools for Claude Code sessions: a relay (mcp-socket-relay.ts) into the ONE runner all chat kinds share. Tools and
// wording come from the native definitions, so a tool added to `mediaTools()` appears here too.
// SECURITY: a call must name an OPEN tool call of this chat. The app's token and session id are readable by anything the chat's
// shell runs, which could otherwise spend with no tool call in the transcript. Claude Code sends `_meta["claudecode/toolUseId"]`.
import { z } from 'zod';
import { mediaTools } from '../harness/tools/media';
import { MEDIA_DOCTRINE } from './instructions';
import type { MediaRunRequest, MediaRunResult } from './runner';
import { RelayCore, buildRelayScript, deployRelay, type RelayAttachment } from '../mcp-socket-relay';

const MEDIA_MCP_DIR = 'claude-code-media-mcp';
const MEDIA_NAMES = { socketTag: 'md', pipeTag: 'media', label: 'Media' } as const;
/** Per-server `timeout` (overrides MCP_TOOL_TIMEOUT). Must outlast the money card's 10 minutes plus generation. */
export const MEDIA_TOOL_TIMEOUT_MS = 15 * 60 * 1000;
/** The transcript watcher can lag the tool starting. */
export const TOOL_CALL_WAIT_MS = 10_000;
const TOOL_CALL_POLL_MS = 100;

export const MEDIA_RELAY_JS = buildRelayScript({
  envPrefix: 'YOUCODED_MEDIA',
  serverName: 'youcoded-media',
  header: "YouCoded's media MCP server (claude-code-media-mcp.ts).",
  unavailableText: 'Making pictures is only available inside the YouCoded app.',
});

export type MediaMcpTool = { name: string; description: string; inputSchema: Record<string, unknown> };
/** Native names, descriptions and schemas as MCP JSON Schema. */
export function mediaToolsAsMcp(): MediaMcpTool[] {
  return mediaTools().map((t) => {
    const json = z.toJSONSchema(t.inputSchema, { target: 'draft-7' }) as Record<string, unknown>;
    delete json.$schema;
    return { name: t.name, description: t.description, inputSchema: json };
  });
}

export interface MediaRelayDeps {
  run: (req: MediaRunRequest) => Promise<MediaRunResult>;
  isClaudeSession: (sessionId: string) => boolean;
  /** The tool name of a call this chat's transcript shows started and not finished, else undefined. */
  toolNameOf: (sessionId: string, toolUseId: string) => string | undefined;
  cwdOf: (sessionId: string) => string | undefined;
  log?: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => void;
  platform?: NodeJS.Platform;
  socketDir?: string;
  /** Test seam. */
  waitMs?: number;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class MediaRelayServer extends RelayCore {
  /** `youcoded-media-<hex>`; the transcript names our tools `mcp__<id>__<tool>`. */
  serverId: string | null = null;
  /** One open tool call runs at most one media call (a replayed id is refused). */
  private readonly claimed = new Set<string>();
  constructor(d: MediaRelayDeps) {
    const names = new Set(mediaTools().map((t) => t.name));
    super({
      ...MEDIA_NAMES,
      isClaudeSession: d.isClaudeSession, log: d.log, platform: d.platform, socketDir: d.socketDir,
      refusedSessionText: 'Making pictures is only available to conversations running in this YouCoded window.',
      failedText: (m) => `Not done: the picture tool failed before anything was sent: ${m}`,
      handle: async (c) => {
        if (!names.has(c.tool)) return { text: `Unknown tool: ${c.tool}`, isError: true };
        // Fail closed: Claude Code always sends it.
        if (!c.toolUseId) return { text: 'Not done: the app could not tell which tool call this is, so nothing was made or charged.', isError: true };
        const wantName = this.serverId ? `mcp__${this.serverId}__${c.tool}` : '';
        if (!wantName || !(await waitForOpenToolCall(d, wantName, c.sessionId, c.toolUseId, c.signal))) {
          // After an interrupt the call is no longer open; the model can ask again.
          return { text: 'Not done: this request does not match a media tool call open in this chat, so nothing was made or charged. If the person interrupted, you may try again.', isError: true };
        }
        const claim = `${c.sessionId}|${c.toolUseId}`;
        if (this.claimed.has(claim)) return { text: 'Not done: this tool call is already being used for a picture, so nothing more was made or charged.', isError: true };
        this.claimed.add(claim);
        try {
        const args = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
        const r = await d.run({ sessionId: c.sessionId, tool: c.tool as MediaRunRequest['tool'], args, cwd: d.cwdOf(c.sessionId) ?? process.cwd(), ...(d.cwdOf(c.sessionId) ? {} : { cwdUnknown: true }), signal: c.signal });
        // cwdUnknown: process.cwd() is the app's folder, which would pass the "inside the project" check wrongly.
        return { text: r.text, ...(r.isError ? { isError: true } : {}) };
        } finally { this.claimed.delete(claim); }
      },
    });
  }
}

/** Waits briefly for a lagging watcher; gives up early on cancel. */
export async function waitForOpenToolCall(d: Pick<MediaRelayDeps, 'toolNameOf' | 'waitMs'>, wantName: string, sessionId: string, toolUseId: string, signal?: AbortSignal): Promise<boolean> {
  const until = Date.now() + (d.waitMs ?? TOOL_CALL_WAIT_MS);
  for (;;) {
    if (d.toolNameOf(sessionId, toolUseId) === wantName) return true;
    if (signal?.aborted || Date.now() >= until) return false;
    await delay(TOOL_CALL_POLL_MS);
  }
}

/** Startup only. */
export function deployMediaRelay(baseDir: string, nodePath: string, socketPath: string, token: string): Promise<RelayAttachment> {
  return deployRelay({
    baseDir, dirName: MEDIA_MCP_DIR, idPrefix: 'youcoded-media', scriptName: 'media-mcp.cjs', script: MEDIA_RELAY_JS,
    envPrefix: 'YOUCODED_MEDIA', nodePath, socketPath, token, tools: mediaToolsAsMcp(), instructions: MEDIA_DOCTRINE,
    toolTimeoutMs: MEDIA_TOOL_TIMEOUT_MS,
  });
}

let attachment: RelayAttachment | null = null;
export function setMediaRelayAttachment(a: RelayAttachment | null): void { attachment = a; }
/** Null while the relay is not ready. */
export function mediaRelayAttachment(): RelayAttachment | null { return attachment; }
