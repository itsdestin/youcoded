// The media tools for CLAUDE CODE sessions (card 267 task 5, design §12): a relay built on the shared relay module
// (../mcp-socket-relay.ts, the same code the Browser uses) that hands each make_picture call to the ONE runner every chat kind shares,
// so a Claude Code chat gets the same card, limit, ledger and result text as a native one. Tool schema and wording come from the native
// tool definitions (harness/tools/media.ts, media/instructions.ts): both chat kinds see identical tools.
//
// The tool list is `mediaTools()` (make_picture, make_sound, make_video), so a tool added there is offered here automatically.
//
// WHY a call must name an OPEN tool call of this chat (review 1, item 12): the app's token and the session id are readable by anything
// the chat's shell runs (a script the model wrote, a nested `claude`), and under Full Auto or "Allow for this chat" such a caller would
// spend with no tool call in the transcript. Claude Code puts its id for the call in `_meta["claudecode/toolUseId"]` (verified
// 2026-12-13, CLI 2.1.346); main requires that id to be a tool call the chat's transcript shows started and without a result.
import { z } from 'zod';
import { mediaTools } from '../harness/tools/media';
import { MEDIA_DOCTRINE } from './instructions';
import type { MediaRunRequest, MediaRunResult } from './runner';
import { RelayCore, buildRelayScript, deployRelay, type RelayAttachment } from '../mcp-socket-relay';

const MEDIA_MCP_DIR = 'claude-code-media-mcp';
const MEDIA_NAMES = { socketTag: 'md', pipeTag: 'media', label: 'Media' } as const;
/**
 * The longest ONE call may take, as Claude Code's own per-server limit. WHY 15 minutes: a money card waits up to 10 minutes for an answer
 * (design §4) and the picture then takes a while to make. Claude Code's default is very long, but a hard limit of ours that is shorter than
 * the card would cut the call off with the card still open. Set in the server's config entry (`timeout`, verified 2026-12-13): it
 * overrides the MCP_TOOL_TIMEOUT environment variable for this server.
 */
export const MEDIA_TOOL_TIMEOUT_MS = 15 * 60 * 1000;
/** How long a call waits for the transcript to show the tool call it names (the watcher can lag the tool starting). */
export const TOOL_CALL_WAIT_MS = 10_000;
const TOOL_CALL_POLL_MS = 100;

export const MEDIA_RELAY_JS = buildRelayScript({
  envPrefix: 'YOUCODED_MEDIA',
  serverName: 'youcoded-media',
  header: "YouCoded's media MCP server (claude-code-media-mcp.ts).",
  unavailableText: 'Making pictures is only available inside the YouCoded app.',
});

export type MediaMcpTool = { name: string; description: string; inputSchema: Record<string, unknown> };
/** The native tools' own names, descriptions and schemas, as MCP JSON Schema. */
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
  /** This run's server id (`youcoded-media-<hex>`), set once the config is deployed: the transcript names our tools `mcp__<id>__<tool>`. */
  serverId: string | null = null;
  /** Tool-call ids a call is using right now. WHY: one open tool call must run at most one media call (a replayed id is refused). */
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
        // WHY fail closed on a missing id: Claude Code is verified to send it; a caller without one is not Claude Code making a tool call.
        if (!c.toolUseId) return { text: 'Not done: the app could not tell which tool call this is, so nothing was made or charged.', isError: true };
        const wantName = this.serverId ? `mcp__${this.serverId}__${c.tool}` : '';
        if (!wantName || !(await waitForOpenToolCall(d, wantName, c.sessionId, c.toolUseId, c.signal))) {
          // WHY the last sentence: after an interrupt the call is no longer open; the model must know it can simply ask again.
          return { text: 'Not done: this request does not match a media tool call open in this chat, so nothing was made or charged. If the person interrupted, you may try again.', isError: true };
        }
        const claim = `${c.sessionId}|${c.toolUseId}`;
        if (this.claimed.has(claim)) return { text: 'Not done: this tool call is already being used for a picture, so nothing more was made or charged.', isError: true };
        this.claimed.add(claim);
        try {
        const args = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
        const r = await d.run({ sessionId: c.sessionId, tool: c.tool as MediaRunRequest['tool'], args, cwd: d.cwdOf(c.sessionId) ?? process.cwd(), ...(d.cwdOf(c.sessionId) ? {} : { cwdUnknown: true }), signal: c.signal });
        // WHY cwdUnknown: process.cwd() is this app's own folder, not the chat's; using it for the "inside the project" check could let an edit_image of the wrong folder through unasked.
        return { text: r.text, ...(r.isError ? { isError: true } : {}) };
        } finally { this.claimed.delete(claim); }
      },
    });
  }
}

/** Is the named tool call, of the wanted tool, open in the chat's transcript? Waits briefly for a watcher that lags the tool starting; gives up early on cancel. */
export async function waitForOpenToolCall(d: Pick<MediaRelayDeps, 'toolNameOf' | 'waitMs'>, wantName: string, sessionId: string, toolUseId: string, signal?: AbortSignal): Promise<boolean> {
  const until = Date.now() + (d.waitMs ?? TOOL_CALL_WAIT_MS);
  for (;;) {
    if (d.toolNameOf(sessionId, toolUseId) === wantName) return true;
    if (signal?.aborted || Date.now() >= until) return false;
    await delay(TOOL_CALL_POLL_MS);
  }
}

/** Write the relay script, tool list and config for this app run (startup only). */
export function deployMediaRelay(baseDir: string, nodePath: string, socketPath: string, token: string): Promise<RelayAttachment> {
  return deployRelay({
    baseDir, dirName: MEDIA_MCP_DIR, idPrefix: 'youcoded-media', scriptName: 'media-mcp.cjs', script: MEDIA_RELAY_JS,
    envPrefix: 'YOUCODED_MEDIA', nodePath, socketPath, token, tools: mediaToolsAsMcp(), instructions: MEDIA_DOCTRINE,
    toolTimeoutMs: MEDIA_TOOL_TIMEOUT_MS,
  });
}

let attachment: RelayAttachment | null = null;
export function setMediaRelayAttachment(a: RelayAttachment | null): void { attachment = a; }
/** What session-manager attaches to a new Claude Code session, or null while the relay is not ready (that session starts without it). */
export function mediaRelayAttachment(): RelayAttachment | null { return attachment; }
