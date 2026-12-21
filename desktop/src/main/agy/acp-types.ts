// Typed shapes of the Agent Client Protocol traffic `agy acp` speaks, limited to what the recordings in
// docs/archive/investigations/2026-12-13-agy-session-provider/phase0-recordings/ show and the ACP spec names.
// WHY hand-written and permissive: agy releases weekly and we cannot pin it. Every field the recordings
// did not prove is optional, and unions keep an `unknown` arm so a new update kind is carried, not crashed on.

export type JsonRpcId = string | number;
interface JsonRpcError { code: number; message: string; data?: unknown }
export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

/** Per-turn token counts, as `session/prompt`'s result carries them. */
export interface AcpTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: Record<string, unknown>;
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    [key: string]: unknown;
  };
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
}

interface AcpModelInfo { modelId: string; name?: string }
export interface AcpSessionSetup {
  sessionId: string;
  models?: { availableModels?: AcpModelInfo[]; currentModelId?: string };
  modes?: { availableModes?: Array<{ id: string; name?: string }>; currentModeId?: string };
  configOptions?: unknown[];
  _meta?: unknown;
}
export interface AcpPromptResult { stopReason: AcpStopReason | string; usage?: AcpTurnUsage }

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name?: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

/** A tool server agy starts for one conversation (`mcpServers` of session/new, resume and load). Only the stdio kind: it is what our own tools are. */
export interface AcpMcpServer { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }

type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export type AcpToolContent =
  | { type: 'content'; content: AcpContentBlock }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: string; [key: string]: unknown };

/** The fields tool_call, tool_call_update and the toolCall inside a permission ask share (agy adds `name`/`args`). */
export interface AcpToolCallFields {
  toolCallId: string;
  /** agy-specific: its own tool name (`run_command`, `write_file`, `read_file`, …). */
  name?: string;
  args?: unknown;
  status?: AcpToolStatus | string;
  kind?: string;
  title?: string;
  locations?: Array<{ path?: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolContent[];
}

export interface AcpPermissionOption { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string }
export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCallFields;
  options: AcpPermissionOption[];
  /** agy-specific: in Accept edits and Auto, why it stopped to ask (`antigravity.autoReview`). */
  _meta?: unknown;
}
export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AcpPlanEntry { content?: string; priority?: string; status?: string }
export interface AcpCommand { name: string; description?: string; input?: { hint?: string } }

/** The `update` object inside a `session/update` notification, discriminated by `sessionUpdate`. */
type AcpSessionUpdate =
  | { sessionUpdate: 'agent_message_chunk'; content: AcpContentBlock; messageId?: string }
  | { sessionUpdate: 'agent_thought_chunk'; content: AcpContentBlock; messageId?: string }
  | { sessionUpdate: 'user_message_chunk'; content: AcpContentBlock; messageId?: string }
  | ({ sessionUpdate: 'tool_call' } & AcpToolCallFields)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCallFields)
  | { sessionUpdate: 'plan'; entries?: AcpPlanEntry[] }
  | { sessionUpdate: 'session_info_update'; title?: string | null; updatedAt?: string | null }
  | { sessionUpdate: 'usage_update'; used?: number; size?: number; cost?: unknown }
  | { sessionUpdate: 'available_commands_update'; availableCommands?: AcpCommand[] }
  | { sessionUpdate: 'current_mode_update'; currentModeId?: string }
  | { sessionUpdate: 'config_option_update'; configOptions?: unknown[] }
  | { sessionUpdate: string; [key: string]: unknown };

export interface AcpSessionNotification { sessionId: string; update: AcpSessionUpdate }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON-RPC error answer, in the agent's own words. */
export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(`ACP ${code}: ${message}`);
    this.name = 'AcpRpcError';
  }
}

/** JSON-RPC's generic "server error" code: agy refused, and its message says why. */
export const isServerRefusal = (error: unknown): error is AcpRpcError => error instanceof AcpRpcError && error.code === -32000;

/**
 * agy says nobody is signed in. WHY the message too: -32000 is JSON-RPC's generic server-error code, so agy may use it for other refusals
 * ("This account is not eligible…"), and those people would be sent round a sign-in that cannot help. "Authentication required" is the
 * answer agy 1.5.32 really gives (tests/fixtures/agy/auth-nokeyring.jsonl). WHY only its start: the program also holds a longer form,
 * "Authentication required. Please visit the URL to log in:", which means the same. Reworded altogether, its own words are shown instead.
 */
export const isSignedOut = (error: unknown): error is AcpRpcError => isServerRefusal(error) && /^ACP -32000: Authentication required(?:[.:]|$)/.test(error.message);

/** Words that could be a link, a code or a command. WHY hosts without a scheme too: "accounts.google.com/…?code=" is as much a link. */
export const UNSHOWABLE = /:\/\/|terminal|`|\b(?:code|token)=|\b[\w-]+(?:\.[\w-]+)+(?::\d+)?[/?]|\b(?:localhost|\d+\.\d+\.\d+\.\d+)\b/i;

/**
 * What agy answered, for a chat, its saved copy or a notice (connected phones get all three). WHY a refusal can be held back: its words are
 * not a fixed list, and one could carry a sign-in link or a terminal command; saying so is better than showing it or inventing a reason.
 */
export const agentWords = (error: unknown): string => {
  const said = error instanceof Error ? error.message : String(error);
  return isServerRefusal(error) && UNSHOWABLE.test(said) ? 'Its answer is not shown here because it has a link, a code or a command in it.' : said;
};

/**
 * The process is gone or never started — distinct from a JSON-RPC error the agent answered with.
 * Lives here (not in the client) so the pure translator can recognise one without importing the process code.
 */
export class AgyProcessError extends Error {
  /** `exit`: how the process ended (its exit code, or the signal's name), when it did. Our own reading, so the log may carry it. */
  constructor(message: string, readonly kind: 'not-running' | 'exited' | 'spawn-failed' | 'folder-missing' | 'timed-out', readonly stderrTail = '', readonly exit: number | string | null = null) {
    super(message);
    this.name = 'AgyProcessError';
  }
}

