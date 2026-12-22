// YouCoded's own tools in an Antigravity chat: hand agy the servers without their secrets, and answer its permission asks by Claude
// Code's rules (agy has neither the never-ask list nor the app's hook, so it asks about every call).
import { forgetCommentAsk, judgeCommentAsk, takeCommentAnswer } from '../cc-outside-comments';
import { shouldAutoApproveDocComment } from '../permission-auto-approve';
import type { AcpMcpServer } from './acp-types';
import type { AgyChatTools } from './mcp-calls';
import type { AgyPermissionAsk } from './host';
import type { AppToolAttachment } from '../session-manager';
import { AgyToolFiles, type ChatToolFile, type ToolFilesOptions, type ToolServerConfig } from './tool-files';
import { failureKind } from './helpers';

/** Null = the chat is already gone. `release` ends what was opened for this chat alone (Browser access). */
export type AttachAppTools = (sessionId: string, cwd: string) => Promise<(AppToolAttachment & { release?: () => void }) | null>;

interface ChatState { tools: AgyChatTools; allowed: ReadonlySet<string>; docCommentsServerId?: string; file: ChatToolFile; release?: () => void }

export class AgyAppTools {
  private attach: AttachAppTools | null = null;
  private readonly chats = new Map<string, ChatState>();
  private readonly files: AgyToolFiles;
  private readonly log?: (message: string, data?: Record<string, unknown>) => void;
  constructor(opts: ToolFilesOptions & { log?: (message: string, data?: Record<string, unknown>) => void } = {}) {
    this.log = opts.log;
    this.files = new AgyToolFiles(opts);
  }

  bind(attach: AttachAppTools): void { this.attach = attach; }
  /** Remove private files a crashed run left. */
  sweep(): Promise<void> { return this.files.sweep(); }

  /** Never throws: a chat without these tools beats no chat. */
  async toolsFor(sessionId: string, cwd: string): Promise<AgyChatTools | 'closed'> {
    const none: AgyChatTools = { servers: [], shownNames: new Map() };
    await this.forget(sessionId);
    if (!this.attach) return none;
    let release: (() => void) | undefined;
    try {
      const attached = await this.attach(sessionId, cwd);
      if (!attached) return 'closed';
      release = attached.release;
      const ending = await this.files.nameEnding();
      const shownNames = new Map<string, string>();
      const settings: Record<string, ToolServerConfig> = {};
      for (const [plain, server] of Object.entries(attached.servers)) {
        // The name agy sees must not differ between chats; `shownNames` leads back to the exact one.
        const name = `${plain.replace(/-[0-9a-f]{8}$/, '')}-${ending}`;
        shownNames.set(name, plain);
        // Claude Code's tool servers inherit this from the environment; the Browser refuses a call without it.
        settings[name] = { ...server, env: { ...server.env, CLAUDE_DESKTOP_SESSION_ID: sessionId } };
      }
      const file = await this.files.create(cwd, settings);
      const servers = Object.entries(settings).map(([name, server]): AcpMcpServer => ({ name, command: server.command, args: [file.launcher, file.settings, name], env: [] }));
      const tools: AgyChatTools = { servers, shownNames, ...(attached.appendPrompt ? { instructions: attached.appendPrompt } : {}), ensure: () => file.ensure() };
      this.chats.set(sessionId, { tools, allowed: new Set(attached.allowedToolNames), file, release, ...(attached.docCommentsServerId ? { docCommentsServerId: attached.docCommentsServerId } : {}) });
      return tools;
    } catch (error) {
      release?.();
      this.log?.('antigravity chat starts without YouCoded\'s tools', { sessionId, error: failureKind(error) });
      return none;
    }
  }

  /** Server names as a person reads them, for "What the assistant was given". */
  shownServers(sessionId: string): string[] {
    const plain = [...(this.chats.get(sessionId)?.tools.shownNames.values() ?? [])].map((p) => p.replace(/-[0-9a-f]{8}$/, ''));
    return [...new Set(plain)];
  }

  /** Null = not one of this chat's own tools. `external` = about a file outside the project. */
  judge(sessionId: string, ask: AgyPermissionAsk): { action: 'allow' } | { action: 'ask'; external: boolean } | null {
    const chat = this.chats.get(sessionId);
    const call = ask.mcpCall;
    const plain = call && chat?.tools.shownNames.get(call.server);
    if (!chat || !call || !plain) return null;
    const toolName = `mcp__${plain}__${call.tool}`;
    if (chat.allowed.has(toolName)) return { action: 'allow' };
    const payload: Record<string, unknown> = { tool_name: toolName, tool_input: call.args, _requestId: ask.requestId, ...(call.helperId ? { agent_id: call.helperId } : {}) };
    const comment = judgeCommentAsk({ sessionId, payload });
    // agy's mode is unknown here, which makes a Word or Excel change ask.
    if (comment === 'approve' || (comment === 'pass' && shouldAutoApproveDocComment(toolName, call.args, undefined, chat.docCommentsServerId))) return { action: 'allow' };
    return { action: 'ask', external: payload.external === true };
  }

  /** Records "Allow for this chat" / Yes for an outside file, which the comment queue checks. */
  answered(requestId: string, decision: Record<string, unknown>): void { takeCommentAnswer(requestId, decision); }
  /** A card went away unanswered. */
  expired(requestId: string): void { forgetCommentAsk(requestId); }
  /** Browser access ends first, then the private file. */
  async forget(sessionId: string): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.chats.delete(sessionId);
    chat.release?.();
    await chat.file.remove();
  }
}
