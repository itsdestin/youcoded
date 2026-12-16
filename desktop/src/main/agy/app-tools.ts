// YouCoded's own tools (links, document comments, Pages, the Browser) in an Antigravity chat.
//
// The servers, their per-chat secrets and the list of tools that never ask all come from SessionManager.attachAppTools, the same
// set-up Claude Code chats use. This file only (1) re-words those config files as the `mcpServers` list agy takes, and (2) answers
// agy's permission asks for these tools by the rules Claude Code chats follow. WHY (2) is needed: Claude Code is told on its command
// line which tools never ask, and sends the rest through the app's hook; agy has neither and simply asks about every call.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { forgetCommentAsk, judgeCommentAsk, takeCommentAnswer } from '../cc-outside-comments';
import { shouldAutoApproveDocComment } from '../permission-auto-approve';
import { isRecord, type AcpMcpServer } from './acp-types';
import type { AgyChatTools } from './mcp-calls';
import type { AgyPermissionAsk } from './host';
import type { AppToolAttachment } from '../session-manager';

/** Sets the tools up for one chat. Null = the chat is already gone. */
export type AttachAppTools = (sessionId: string, cwd: string) => Promise<AppToolAttachment | null>;

interface ChatState { tools: AgyChatTools; allowed: ReadonlySet<string>; docCommentsServerId?: string }

/** Already unguessable (document comments per chat, the Browser per app run); their exact names are matched elsewhere, so they are kept. */
const HAS_RANDOM_NAME = /-[0-9a-f]{8}$/;

export class AgyAppTools {
  private attach: AttachAppTools | null = null;
  private readonly chats = new Map<string, ChatState>();
  /**
   * WHY one tag per app run, not per chat: agy keeps a small folder for every server name it has ever seen
   * (`~/.gemini/antigravity-cli/mcp/<name>`, measured on 1.5.32) and never removes it, so a new name per chat would pile up.
   */
  private readonly runTag = randomBytes(4).toString('hex');
  constructor(private readonly log?: (message: string, data?: Record<string, unknown>) => void) {}

  bind(attach: AttachAppTools): void { this.attach = attach; }

  /** The chat's tool servers. Never throws: a chat without YouCoded's tools is better than no chat. */
  async toolsFor(sessionId: string, cwd: string): Promise<AgyChatTools> {
    const servers: AcpMcpServer[] = [];
    const shownNames = new Map<string, string>();
    this.chats.delete(sessionId);
    try {
      const attached = await this.attach?.(sessionId, cwd);
      if (!attached) return { servers, shownNames };
      for (const file of attached.mcpConfigPaths) {
        try {
          for (const [plain, server] of Object.entries(serversIn(await fs.promises.readFile(file, 'utf8')))) {
            const name = HAS_RANDOM_NAME.test(plain) ? plain : `${plain}-${this.runTag}`;
            // WHY the chat's id is added: Claude Code's tool servers inherit it from its environment, and the Browser refuses a call without it.
            const env = { ...server.env, CLAUDE_DESKTOP_SESSION_ID: sessionId };
            servers.push({ name, command: server.command, args: server.args, env: Object.entries(env).map(([key, value]) => ({ name: key, value })) });
            shownNames.set(name, plain);
          }
        } catch (error) {
          // WHY only the kind of error: a JSON error message quotes the file, and these files hold the chat's secrets.
          this.log?.('antigravity chat starts without one of YouCoded\'s tools: its settings could not be read', { sessionId, error: (error as NodeJS.ErrnoException).code ?? (error as Error).name });
        }
      }
      this.chats.set(sessionId, { tools: { servers, shownNames }, allowed: new Set(attached.allowedToolNames), ...(attached.docCommentsServerId ? { docCommentsServerId: attached.docCommentsServerId } : {}) });
    } catch (error) {
      this.log?.('antigravity chat starts without YouCoded\'s tools', { sessionId, error: (error as NodeJS.ErrnoException).code ?? (error as Error).name });
    }
    return { servers, shownNames };
  }

  /** Null = not one of this chat's own tools. `external` = the card about a file outside the project. */
  judge(sessionId: string, ask: AgyPermissionAsk): { action: 'allow' } | { action: 'ask'; external: boolean } | null {
    const chat = this.chats.get(sessionId);
    const call = ask.mcpCall;
    const plain = call && chat?.tools.shownNames.get(call.server);
    if (!chat || !call || !plain) return null;
    const toolName = `mcp__${plain}__${call.tool}`;
    if (chat.allowed.has(toolName)) return { action: 'allow' };
    const payload: Record<string, unknown> = { tool_name: toolName, tool_input: call.args, _requestId: ask.requestId, ...(call.helperId ? { agent_id: call.helperId } : {}) };
    const comment = judgeCommentAsk({ sessionId, payload });
    // WHY no mode is passed: agy's mode is not known here, and "unknown" makes a Word or Excel change ask, the careful answer.
    if (comment === 'approve' || (comment === 'pass' && shouldAutoApproveDocComment(toolName, call.args, undefined, chat.docCommentsServerId))) return { action: 'allow' };
    return { action: 'ask', external: payload.external === true };
  }

  /** A card was answered: records "Allow for this chat" / Yes for an outside file, which the comment queue checks. Any other card is ignored. */
  answered(requestId: string, decision: Record<string, unknown>): void { takeCommentAnswer(requestId, decision); }
  /** A card went away unanswered. */
  expired(requestId: string): void { forgetCommentAsk(requestId); }
  forget(sessionId: string): void { this.chats.delete(sessionId); }
}

function serversIn(text: string): Record<string, { command: string; args: string[]; env: Record<string, string> }> {
  const parsed = JSON.parse(text) as { mcpServers?: Record<string, unknown> };
  const out: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
  for (const [name, server] of Object.entries(parsed.mcpServers ?? {})) {
    if (!isRecord(server) || typeof server.command !== 'string') continue;
    out[name] = { command: server.command, args: (server.args as string[] | undefined) ?? [], env: (server.env as Record<string, string> | undefined) ?? {} };
  }
  return out;
}
