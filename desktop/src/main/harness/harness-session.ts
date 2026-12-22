// The native runtime's turn driver: each step is one streamText call; its tool calls run in the model's order; results
// feed the next step. Only existing TranscriptEventType values are emitted; budget stops are permission asks.
import { guardDownload } from './download-guard';
import { withChatGptRequest } from '../providers/chatgpt-request-diagnostics';
import { classifyProviderError } from '../providers/provider-error-code';
import { isContextOverflow, ContextCannotFitError } from '../providers/context-overflow';
import { capResultAndSave } from './tool-result-room';
import { imageTooLarge, manyImageEdgeLimit } from '../providers/image-too-large';
import { attemptWasCostly } from './retry-cost';
import { classifyFailure, abortableDelay, retryWaitMs, logTurnFailure, NoInternetError, failedAgainstLocalServer, TEMPORARY_RETRY_DELAYS_MS } from '../providers/provider-failure';
import { checkInternet as realCheckInternet } from '../network-check';
import { truncationRecovery, CONTINUE_TURN_TEXT, newRecoveryState, noteProgress, retryWithoutThinkingOptions, reasoningMetadataIsSigned, THOUGHT_BUT_NO_ANSWER_TEXT, type StepOptions } from './truncation-recovery';
import { judgeToolCall } from './tool-loop-guard';
import { boostedOutputCap } from '../providers/output-cap';
import { cacheTokensForStep } from './cache-usage';
import { SessionReasoning, type SessionReasoningWiring } from './reasoning/session-policy';
import type { EffortLevel } from '../../shared/reasoning-types';
import { EventEmitter } from 'events';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { LanguageModel, ModelMessage } from 'ai';
import { ai } from './ai-sdk';
import { SessionTools } from './session-tools';
import { ModelHistory } from './model-history';
import { CompactionSummary } from './compaction-summary';
import { openAIContinuationBinding, openAIContinuationMessages } from './openai-continuation';
import {
  keptStepContent, holdsThinking, withoutThinkingMessage, withoutThinking, tagThinkingRoute, thinkingRouteOf,
  routeKey as thinkingRouteKey, thinkingRefusal, carryableReasoning, rememberThinkingRefusal, thinkingRefusedFor, type ThinkingRoute,
} from './reasoning-history';
import {
  AcceptedHistoryCapture,
  type AcceptedHistorySeed,
  type AcceptedHistoryTransformation,
  type AttemptId,
} from './accepted-history-capture';
import type { TranscriptEvent, TranscriptEventType, DataOf, EventOf, TranscriptUsage, InjectedMeta, FloorStop } from '../../shared/types';
import type { ModelBinding } from '../../shared/provider-types';
import type { HarnessManifest } from '../../shared/harness-manifest';
import type { PermissionDecision, PermissionRule } from '../../shared/permission-types';
import { adminRuleFor } from '../../shared/admin-approval';
import { applyAdminApproval } from './admin-approval';
import { bashGrantOptions, type GrantScope } from '../../shared/bash-grant-shapes';
import { folderRulesFor, isFileEditTool } from '../../shared/edit-grants';
import { getShell } from './tools/bash';
import type { NativeTool, ServedRead, ToolContext, ToolResultPayload, ToolServices } from './tools/types';
import { canonicalize, checkPathGuard, workspaceMatchFor } from './tools/guards';
import { outsideCommentsVerdict } from './tools/doc-comments-tools';
import { judgeCommand } from './tools/command-judgement';
import type { Allowance } from '../../shared/work-limit';
import { protectedConfigStop } from './tools/protected-config-bash';
import { refuseMessage, visibleSudoLines } from './tools/admin-command';
import * as os from 'os';
import { readImageFromDisk, MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES_PER_TURN, MAX_ATTACHMENT_BYTES, imageNote, withEdgeCap } from './image-support';
import { collapseOversizedImageParts, collapseLargestImageParts, fitHistoryToImageLimits, fitHistoryToImageLimitsSync, userAttachmentParts } from './image-history';

// Tools whose permission subject is not a path (a command, skill id or consent key), so the path guard and path rules
// must not read it as one.
const NON_PATH_SUBJECT_TOOLS = new Set(['Bash', 'Skill', 'Task',
  // A query or URL is not a path: canonicalized, a URL ending in a credential-like name was hard-denied.
  'WebSearch', 'WebFetch']);

/** Reads outside the project raise no card: Bash can already read them, credential paths are hard-denied above, and
 *  reading changes nothing. Write and Edit stay gated. */
const READ_ONLY_PATH_TOOLS = new Set(['Read', 'Grep', 'Glob']);
/** Calls in one step that may run together: they change nothing and raise no card by default, so order cannot matter.
 *  Results are still recorded in the model's order. WebFetch is out: two fetches of a new site would show two cards. */
const CONCURRENT_SAFE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'WebSearch']);
/** So 30 Greps do not start 30 processes. */
const MAX_CONCURRENT_LOOKUPS = 8;
/** Key-order-independent, so reordered keys count as one repeat. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
/** A poll is meant to repeat; BASH_OUTPUT_READS_PER_TURN guards it instead. */
const DOOM_LOOP_EXEMPT_TOOLS = new Set(['BashOutput']);
/** A chatty build returns new output every poll, so only a flat cap bounds it. */
export const BASH_OUTPUT_READS_PER_TURN = 8;

// Only for these is a missing outside path certainly a mistake to redirect to the workspace file. Not Write: creating
// a new outside file is a real request.
const REQUIRES_EXISTING_TARGET = new Set(['Read', 'Edit']);

/** Never throws: an unreadable target is "not a file". */
function isExistingFile(absPath: string): boolean {
  try { return fs.statSync(absPath).isFile(); } catch { return false; }
}

/** The rules an "Always allow" persists. The renderer picks only a width; patterns are re-derived here, since
 *  remembered rules override the deny-list. Empty = remember nothing. Routed helper asks must use this too. */
export function rememberedRulesFor(
  toolName: string,
  subject: string | undefined,
  scope: GrantScope | undefined,
  cwd?: string,
  opts: { chains?: boolean } = {},
): PermissionRule[] {
  if (toolName === 'Bash' && typeof subject === 'string') {
    // Not trimmed: the exact rule must equal what the engine compares.
    const options = bashGrantOptions(subject, opts);
    // No grant of any width (e.g. a bare `git push`): fail closed.
    if (options.length === 0) return [];
    // A width not offered falls back to the narrowest.
    const picked = options.find((o) => o.scope === (scope ?? 'exact')) ?? options[0];
    // A joined command stores one rule per part.
    return picked.rules ?? [picked.rule];
  }
  // A folder rule covers Edit and Write; if no folder can be derived, the exact rule. Secret and outside files offer
  // no Always allow.
  if (scope === 'folder' && isFileEditTool(toolName) && typeof subject === 'string') {
    const folderRules = folderRulesFor(subject, cwd);
    if (folderRules) return folderRules;
  }
  // Security: Task has no subject only for task_id calls; a tool-wide rule would pre-approve every future hire, so
  // remember nothing.
  if (toolName === 'Task' && subject === undefined) return [];
  if (subject === undefined) return [{ tool: toolName, action: 'allow' }];
  // 'exact', or a path containing '*' would be a wildcard grant.
  return [{ tool: toolName, pattern: subject, action: 'allow', match: 'exact' }];
}

import { formatAnswers } from './tools/ask-user-question';
import { formatArgErrors } from './tools/arg-errors';
import { parseToolArgs } from './tool-args';
import { PermissionCallbackFailure, permissionCallback, finalizeRemainingCalls, unexpectedToolThrowResult } from './tool-group-finalization';
import { appendUserHistory, claimBusyMessage, supersedeToolGroup, userMessageData, type UserPart, type ModelAttachment } from './busy-message-boundary';
import type { AskRequest, AskDecision } from './permission-broker';
import { CLOUD_DEFAULT, type CapabilityProfile, type ImageLimits } from './capability-profile';
import { adaptForWire, encodeImagesForWire } from './wire-adapter';
import { LocalPrewarm } from './local-prewarm';
import { summarizePrompt, estimateTokens, contextBudget, planContextBudget, selectCompactionCut, isJunkSummary, summaryOrStandIn, summaryProvenanceNote, markAppGenerated, fitSummaryToolOutputs, validateCompactionCandidate, hasSummaryHeadings, withoutReasoning, SUMMARY_NUDGE } from './compaction';
import { toReport, type PrefillProgress } from '../providers/prefill-progress';
import { messageTokens, messagesTokens, requestOccupancy, requestFixedTokens, type UsageAnchor, APPROX_CHARS_PER_TOKEN } from './message-size';
import { createSkillTool } from './tools/skill';
import { createTaskTool } from './tools/task';
import { ModelSearchTool } from './tools/model-search';
import { BUILTIN_ROSTER, type SpecialistRoster } from './specialists/registry';
import type { ShellRegistry } from './shell-registry';
import type { RunningCalls } from './askpass/running-calls';
import type { AdminPasswordServiceLike } from './admin-password-service';
import { createSkillCatalog, type SkillCatalog } from './skills/skill-catalog';
import { fitInjection } from './injection/injection-budget';
import { pendingRules, deliverRules } from './injection/rule-delivery';
import type { PathTrigger } from './injection/path-triggers';
import type { TriggerIndex } from './injection/path-triggers';
import { retainedRuleMessages } from './injection/retained-rule-visibility';
import { mcpToolsFor, estimateToolSchemaTokens } from './mcp/mcp-tools';
import type { ReadyServer } from './mcp/mcp-manager';
import {
  costForUsage, costForSteps, preferredCostUsd, providerCostFromMetadata, servedByFromMetadata,
  type ModelPricing,
} from './pricing';
import { log } from '../logger';
import { capRetryFor } from './output-cap-retry';
import { contextUsedAfterStep, carriesReasoning } from './context-meter';
import { silentOverflowKind } from '../providers/overflow-patterns';
import { SilentContextOverflow } from '../providers/context-overflow';

export interface HarnessSessionOpts {
  sessionId: string; cwd: string; harness: HarnessManifest; binding: ModelBinding;
  /** Must run before any model or history mutation. */
  assertReady?: () => void;
  /** null = unknown; the profile's assumed window is used. */
  contextLength?: number | null;
  /** The resolved event is already saved. A rejection leaves history unchanged and emits no marker. */
  commitCompaction?: (proposal: {
    event: EventOf<'compact-summary'>; resumeFromEventUuid: string; coveredThroughEventUuid: string;
    sourceRevision: number; eventUuids: string[];
  }) => Promise<EventOf<'compact-summary'>>;
  /** Price of the bound model; a model swap never reprices earlier turns. */
  pricing?: ModelPricing | null;
  /** Costs nothing (local engine or all-zero rate card). */
  free?: boolean;
  /** Absent = plain chat with no tool plumbing. */
  tools?: NativeTool[];
  /** Synchronous claim; `restore` returns it if the append fails. No await between. */
  takeReadyBusyMessage?: () => ({ id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; restore?: () => void } | undefined);
  /** Pure permission decision for (tool, subject) — the configured layers
   *  (preset/mode/deny-list/remembered). Absent → every gated tool asks. */
  decide?: (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean; work?: Allowance }) => Promise<PermissionDecision>;
  /** Raise an interactive permission ask (broker.ask bound to this session).
   *  Also the surface for the max_steps / doom_loop budget asks. */
  askUser?: (req: AskRequest) => Promise<AskDecision>;
  /** Absent = nothing about thinking is sent. */
  reasoning?: SessionReasoningWiring;
  /** Assembled once; falls back to the harness's prompt. */
  systemPrompt?: string;
  /** The pieces of `systemPrompt` for the context panel; re-assembling could differ from what the model got. */
  promptParts?: Array<{ id: string; label: string; text: string }>;
  toolServices?: ToolServices;
  /** Test hook: retry backoff (ms). */
  retryDelays?: number[];
  /** Test hook: the online check after a network error. */
  checkInternet?: () => Promise<boolean>;
  /** Test hook: stall warning, then the wait before retry or error (ms). */
  stallWarningMs?: number;
  stallCountdownMs?: number;
  /** Test hook: the longer first-token budget (default prefillBudgetMs). */
  prefillWarningMs?: number;
  /** Absent = CLOUD_DEFAULT. */
  profile?: CapabilityProfile;
  /** Injected so tests do not scan the real skills folder. */
  skillCatalog?: SkillCatalog;
  /** Path-indexed project rules; absent = no injection. */
  triggers?: TriggerIndex;
  mcpServers?: ReadyServer[];
  /** Second gate against helpers hiring helpers: createChild also leaves Task out of their tools. */
  isSpecialistChild?: boolean;
  /** A helper reads the sites its parent chat already approved. */
  parentApprovedSites?: () => ReadonlySet<string>;
  /** Folders readable without an outside-folder prompt. Security: only the spilled-report folder, never the whole
   *  session folder, which holds other chats. */
  internalReadRoots?: string[];
  /** The folder's specialist roster; the Task tool is rebuilt from it each turn. Absent = built-ins. */
  specialistRoster?: SpecialistRoster;
  /** Host-owned background commands; absent, Bash refuses a background start. */
  shells?: ShellRegistry;
  runningCalls?: RunningCalls;
  /** Sudo askpass variables, only when the askpass server started. */
  adminPasswordEnv?: Record<string, string>;
  /** askUpFront runs after approval and before a visibly-sudo command spawns; wipeUpfront clears an unused hold. */
  adminPasswordService?: Pick<AdminPasswordServiceLike, 'askUpFront' | 'wipeUpfront'> & Partial<Pick<AdminPasswordServiceLike, 'takeRefusal'>>;
}
// `serialToolCalls` disables parallel calls (local engine); `cacheKey` pins the ChatGPT prompt cache; a helper never
// takes a chat's local slot.
export type ModelFactory = (
  binding: ModelBinding,
  opts?: { serialToolCalls?: boolean; onPrefillProgress?: (p: PrefillProgress) => void; cacheKey?: string; helper?: boolean },
) => Promise<LanguageModel>;

interface ParallelToolCallMetadata {
  itemId: string; toolCallId: string; toolName: string; input: string; index: number; count: number;
}
interface ToolCall {
  toolCallId: string; toolName: string; input: any;
  parallelToolCall?: ParallelToolCallMetadata;
}
// Provider usage flattened to the transcript's shape.
export interface StepUsage {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number;
  /** Thinking tokens, a subset of outputTokens. Absent = not reported. */
  reasoningTokens?: number;
}
interface StepResult {
  text: string; toolCalls: ToolCall[]; usage: StepUsage;
  requestAnchor?: Omit<UsageAnchor, 'inputTokens'>;
  /** Provider-reported only, never the estimate. */
  measuredUsage?: StepUsage;
  /** Both totals are known. */
  completeMeasuredUsage?: boolean;
  finishReason: string | undefined; interrupted: boolean;
  /** So the turn loop can tell the capture what became of the attempt. */
  attempt: AttemptId;
  /** The SDK's assistant messages (Responses models only). */
  responseMessages: ModelMessage[];
  /** Unfiltered SDK messages, for keeping reasoning. Empty when interrupted. */
  rawResponseMessages?: ModelMessage[];
  /** The provider's own USD figure; undefined is "not reported", never $0. */
  providerCostUsd?: number;
  /** The saved message carries its thinking into the next request. */
  reasoningReplayed?: boolean;
  servedBy?: string; // card #69: company OpenRouter says served this request; diagnostic only
  /** First output chunk to stream end; excludes prefill, tools and asks. */
  generationMs: number;
  /** Preparing cards whose call never completed; the empty-step retry withdraws them or they spin beside the retry's. */
  pendingPreparing: { toolCallId: string; toolName: string; chars: number }[];
  /** Text part ids, discarded if the empty-step retry drops them. */
  textPartIds?: string[];
  /** What recovery needs to know whether a cut-off block can be sent back. */
  reasoningText?: string;
  reasoningSigned?: boolean;
}

// One accessor for the chunk field.
function deltaText(part: any): string { return part.text ?? part.delta ?? ''; }

function mapStopReason(finishReason: string | undefined): string {
  switch (finishReason) {
    case 'stop': return 'end_turn';
    case 'length': return 'max_tokens';
    case 'content-filter': return 'refusal';
    default: return finishReason ?? 'unknown';
  }
}

// Finish reasons eligible for the empty-step retry; keep in step with mapStopReason. 'tool-calls' and 'error' with no
// parsed call mean every call was dropped. 'length' and refusals stay excluded.
const ORDERLY_EMPTY_FINISHES = new Set(['stop', 'unknown', 'other', 'tool-calls', 'error']);

/** Per-tool advice for a cut result, naming only parameters that tool has. No entry, no advice. */
const FIT_MORE_HINT: Record<string, string> = {
  Read: 'Re-run with a narrower offset/limit window',
  Bash: 'Re-run piping through head, tail, or wc -l',
  Grep: 'Re-run with a narrower pattern or output_mode: "count"',
  Glob: 'Re-run with a narrower glob pattern',
  WebSearch: 'Re-run with a narrower query',
  WebFetch: 'Fetch a more specific URL or section',
};

// Cuts a tool message's results to `maxChars`, split evenly, with a notice so a fragment is not read as complete.
export function truncateToolMessage(msg: ModelMessage, maxChars: number): ModelMessage {
  if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;
  const parts = msg.content as any[];
  const results = parts.filter((p) => p?.type === 'tool-result');
  if (results.length === 0) return msg;
  const per = Math.max(500, Math.floor(maxChars / results.length));
  return {
    ...msg,
    content: parts.map((p: any) => {
      if (p?.type !== 'tool-result') return p;
      // Content outputs too: keep text, drop files.
      if (p.output?.type === 'content' && Array.isArray(p.output.value)) {
        const text = p.output.value.filter((v: any) => v?.type === 'text').map((v: any) => v.text).join('\n');
        const hasFile = p.output.value.some((v: any) => v?.type === 'file');
        if (!hasFile) return { ...p, output: { type: 'text', value: text } };
        const note = `[image dropped — this result alone exceeds the model's context window; re-run ${p.toolName ?? 'the tool'} if you need to see it again]`;
        return { ...p, output: { type: 'text', value: text ? `${text}\n${note}` : note } };
      }
      const value = p.output?.value;
      if (typeof value !== 'string' || value.length <= per) return p;
      const dropped = value.length - per;
      const hint = FIT_MORE_HINT[p.toolName];
      return {
        ...p,
        output: {
          ...p.output,
          value: value.slice(0, per) +
            `\n\n[truncated — ${dropped.toLocaleString()} more characters were dropped because this result alone exceeds the model's context window.${hint ? ` ${hint}.` : ''}]`,
        },
      };
    }),
  } as ModelMessage;
}

// The most actionable message from an SDK error (the detail is in the response body). A blank or '[object Object]'
// message counts as none.
function isUsableMessage(s: unknown): s is string {
  return typeof s === 'string' && s.trim().length > 0 && s.trim() !== '[object Object]';
}

export function describeProviderError(err: any): string {
  // A thrown string is the detail.
  if (typeof err === 'string') {
    return isUsableMessage(err) ? err.trim() : 'The model request failed.';
  }
  const api = err?.lastError ?? err;            // unwrap the retry wrapper
  const status = api?.statusCode ?? api?.status;
  let detail: string | undefined;
  const parsedBody = (() => {
    if (api?.data && typeof api.data === 'object') return api.data;
    if (typeof api?.responseBody === 'string') {
      try { return JSON.parse(api.responseBody); } catch { /* non-JSON body */ }
    }
    return undefined;
  })();
  const errObj = parsedBody?.error ?? parsedBody;
  detail = errObj?.metadata?.raw ?? errObj?.message ?? parsedBody?.message;
  if (isUsableMessage(detail)) {
    // An engine load failure already reads complete.
    return status && errObj?.type !== 'model_load_failed' ? `${detail.trim()} (provider error ${status})` : detail.trim();
  }
  const sdkMessage = api?.message ?? err?.message;
  return isUsableMessage(sdkMessage) ? sdkMessage.trim() : 'The model request failed.';
}
// Every tool call needs a result, or the saved history is rejected by providers.
const CANCELED_TOOL_TEXT = 'Canceled: the user interrupted this action.';

// States that the user took the turn back; inviting a guess kept the model working.
const DISMISSED_TOOL_TEXT =
  'The user closed this question without answering and took over. Stop here and wait for their next message.';

// A policy refusal does not end the turn (the evaluator relies on the model answering after it).
const REFUSED_ASK_TEXT =
  'The user dismissed the question without answering. Continue with your best judgment, or ask differently in plain text.';

// Not the "interrupted" text: the user did not interrupt.
const NOT_RUN_TOOL_TEXT = 'Not run: the turn ended when the user closed the question.';

// Shows as "Question closed", not a dead session.
const DISMISSED_STOP_REASON = 'question_dismissed';

/** Record the result, then end the turn. Not a ToolResultPayload flag, so no ordinary tool can end a turn. */
type EndTurnResult = { kind: 'end-turn'; payload: ToolResultPayload };

// A provider can hold the socket open and send nothing: warn after the first delay, act after the second.
const STALL_WARNING_MS = 60_000;          // silence tolerated before we warn
const STALL_RETRY_COUNTDOWN_MS = 15_000;  // grace after the warning before acting
/** Minimum gap between argument-progress emits per call. */
const TOOL_PREPARING_EMIT_MS = 300;
// consumeStep's retry signal. Automatic: only on the first attempt with nothing countable streamed (argument fragments
// do not count: nothing ran or shows). Manual: must emit dropPart first, or the re-run merges into the old text.
const STALL_RETRY = Symbol('stall-retry');
// Silence outlasted the countdown and no retry is safe.
export class StreamStallError extends Error {
  /** A model still reading its prompt has not "stopped responding". */
  constructor(totalMs: number, phase: 'prefill' | 'streaming' = 'streaming', promptTokens = 0) {
    const secs = Math.round(totalMs / 1000);
    super(
      phase === 'prefill'
        ? `The model didn't begin responding within ${secs} seconds while reading a `
          + `${promptTokens.toLocaleString()}-token prompt. Local models process long prompts slowly; `
          + `a shorter prompt (read less of the file, or use Grep) will start faster.`
        : `The model stopped responding — no data received for ${secs} seconds. `
          + `The provider may be stalled; send your message again to retry.`,
    );
    this.name = 'StreamStallError';
  }
}

// Under this prompt size, no "reading your prompt" notice (it would only flicker).
const PROMPT_PROCESSING_NOTICE_TOKENS = 2_000;
// Before prefill the engine may load a model for minutes with no signal, so the base is generous.
const PREFILL_BASE_MS = 240_000;
const PREFILL_MS_PER_TOKEN = 20;          // ≈50 tok/s of prompt processing
const PREFILL_MAX_MS = 15 * 60_000;       // a hung server must still surface

export function prefillBudgetMs(promptTokens: number): number {
  const scaled = PREFILL_BASE_MS + Math.max(0, promptTokens) * PREFILL_MS_PER_TOKEN;
  return Math.min(scaled, PREFILL_MAX_MS);
}

/** What a durable history checkpoint is made of. */
export interface AcceptedHistorySnapshot {
  revision: number;
  eventUuids: string[];
  transformation: AcceptedHistoryTransformation | undefined;
  messages: ModelMessage[];
  binding: string;
  assemblyDigest: string;
}

// send() is not re-entrant: `abort`, `interrupted` and `history` are single-slot. Callers serialize; it throws on
// overlap.
/** The `injected` label picks which card folds the turn; one function so runNotice and spliceNotice agree. */
function injectedLabel(meta?: InjectedMeta): string {
  if (meta?.kind === 'shell') return 'shell-complete';
  if (meta?.kind === 'shell-running') return 'shell-running';
  return 'specialist-report';
}

export class HarnessSession extends EventEmitter {
  private readonly modelHistory = new ModelHistory();
  // Read-only here: every change goes through `log`, which keeps each message's events beside it.
  private get history(): ModelMessage[] { return this.modelHistory.messages; }
  private abort: AbortController | null = null;
  private interrupted = false;
  /** The engine refused the last request though our estimate fit. Kept so Summarise can still fall back to the app's
   *  own note; cleared by the next turn or summary. */
  private windowRefused = false;
  private _currentUsageProgress: TranscriptEvent | null = null;
  private lastUsageProgressTimestamp = 0;
  /** For a window that attaches mid-turn; null before a measurement and after the turn. */
  get currentUsageProgress(): TranscriptEvent | null { return this._currentUsageProgress; }
  // Steers drained at the top of the next iteration; leftovers are reported via drainUnappliedSteers().
  private pendingSteers: string[] = [];
  // Previous step's prompt size, for "how much is new". 0 = full prefill (first step, or history rewritten).
  private lastStepPromptTokens = 0;
  binding: ModelBinding;
  /** Provider, model and account as stamped by the factory; an account can change with no setBinding. */
  private continuationBinding: string | undefined;
  /** The identity a restored history was accepted under: until the first request, a checkpoint under another would
   *  replay to a backend that never issued its ciphertext. */
  private seededContinuationBinding: string | undefined;
  /** Which transcript events the current history comes from. Every history mutation must report here. */
  private capture = new AcceptedHistoryCapture();

  /** For send()'s catch, which keeps partial text without a StepResult. */
  private lastAttempt: AttemptId | undefined;

  private readRegistry = new Map<string, string>();  // canonical path → content fingerprint at last Read (tools/file-fingerprint.ts)
  /** What Read served. Clear wherever history is cut or replaced, or Read vouches for text the model no longer sees. */
  private servedReads = new Map<string, ServedRead>();
  /** Cleared wherever servedReads is. */
  private servedSkills = new Set<string>();
  private toolCallCount = 0;
  private bashOutputReadsThisTurn = 0;   // G-1 per-turn cap, reset in beginTurn
  private todos: ToolContext['todos'] = [];
  /** Where the next Bash call starts; not saved. */
  private shellCwd: string | null = null;
  /** Env kept by `persistent_env`; not saved. */
  private shellEnv: Record<string, string> | null = null;
  private externalEditsAllowed = false;
  /** "Allow for this chat" for edits inside the project: memory only, root only. Secret, outside-path and saved-rule
   *  floors still ask first. */
  private editsAllowedForChat = false;
  /** Same, for comment tools on outside files. */
  private outsideCommentsAllowed = false;
  /** Sites approved in this chat. A helper writes only its own set and also reads its parent's. */
  readonly approvedSites = new Set<string>();
  private adminCommandsAllowed = false; // memory-only consent, never serialized
  private retryDelays: number[];
  // Re-assigned by setBinding.
  private profile: CapabilityProfile;
  private readonly injectedTriggerIds = new Set<string>();
  private retainedTriggerMessages = new Set<string>();

  private reconcileTriggerVisibility(): void {
    this.injectedTriggerIds.clear();
    this.retainedTriggerMessages = retainedRuleMessages(this.history);
  }
  /** Images already delivered. Whatever drops or trims history must forget them, or Read claims one is visible when it
   *  is not. */
  private shownImages = new Map<string, { mtime: number; toolCallId: string }>();
  /** The host sizes a /skill body with this; re-resolving there could drift. */
  get profileSnapshot(): Readonly<CapabilityProfile> { return this.profile; }
  private get maxOutputTokens(): number {
    const base = this.profile.outputCap ?? this.opts.harness.limits?.maxTokens ?? 4096;   // provider policy, else manifest
    // A provider refusal can lower the cap for the rest of this turn; never above the profile's.
    return this.turnCapOverride !== undefined ? Math.min(base, this.turnCapOverride) : base;
  }
  private get requestedCap(): number {
    const o = this.stepOptions.maxTokensOverride;
    return o !== undefined ? Math.min(o, this.turnCapOverride ?? Infinity) : this.maxOutputTokens;
  }
  private turnCapOverride: number | undefined;
  /** Spend of the attempt that just threw; null if it produced no chunk (not billed). Estimated. */
  private attemptSpend: (() => { inputTokens: number; outputTokens: number } | null) | null = null;
  /** Estimated spend of retried attempts, added to the turn's total. */
  private failedAttemptUsage = { inputTokens: 0, outputTokens: 0 };
  private takeFailedAttemptUsage(): { inputTokens: number; outputTokens: number } {
    const u = this.failedAttemptUsage; this.failedAttemptUsage = { inputTokens: 0, outputTokens: 0 }; return u;
  }
  /** Options for the step being requested (set by recovery). */
  private stepOptions: StepOptions = {};
  /** Thinking used the whole allowance: Keep going starts with thinking off and a bigger cap. */
  private thinkingCutoffEnded = false;
  private resumeThinkingOff = false;
  /** A picture edge cap the provider named; kept until a model switch. */
  private tightenedEdgePx: number | null = null;
  /** The one picture-limit read. */
  get imageLimits(): ImageLimits { return withEdgeCap(this.profile.imageLimits, this.tightenedEdgePx); }

  // The window's occupancy from the last step's prompt and reply. Not the turn's usage.inputTokens, which sums every
  // step and re-counts history.
  private _contextUsedTokens: number | null = null;
  private usageAnchor: UsageAnchor | null = null;
  private failedCompactionRevision: number | null = null;
  private overflowOutputStarted = false;
  private legacyReopenFit = false;
  /** Falls back to an estimate for providers that report no usage, matching the turn-complete payload. */
  get contextUsedTokens(): number | null {
    if (this.usageAnchor) return requestOccupancy({
      history: this.history, identity: this.requestSizingIdentity(), revision: this.capture.revision,
      fixedCost: this.requestFixedCost(), anchor: this.usageAnchor,
    }).tokens;
    return this._contextUsedTokens ?? this.estimateContextTokens();
  }
  /** Null when nothing knows the window. */
  get contextWindowTokens(): number | null { return this.opts.contextLength ?? null; }

  /** Picks the thinking options for every request. */
  private reasoningPolicy: SessionReasoning;

  private readonly tools: SessionTools;
  private readonly summary: CompactionSummary;

  get droppedMcpServers(): readonly string[] { return this.tools.dropped; }
  private get toolByName(): Map<string, NativeTool> { return this.tools.byName; }
  private buildAiTools(): Record<string, any> { return this.tools.build(); }
  private requestFixedCost(): number { return this.tools.fixedCost(this.systemText); }
  loadSkillBody(id: string): { text: string; file: string } {
    const loaded = this.tools.scopedSkills().load(id);
    return { text: loaded.body, file: loaded.file };
  }

  constructor(private opts: HarnessSessionOpts, private modelFactory: ModelFactory) {
    super();
    this.binding = opts.binding;
    this.reasoningPolicy = new SessionReasoning(opts.reasoning, () => this.profile.providerType, () => this.binding);
    this.summary = new CompactionSummary({
      sessionId: opts.sessionId, reasoning: this.reasoningPolicy,
      systemText: () => this.systemText, profile: () => this.profile, contextLength: () => this.opts.contextLength,
      maxOutputTokens: () => this.maxOutputTokens, abort: () => this.abort, interrupted: () => this.interrupted,
    });
    this.retryDelays = opts.retryDelays ?? TEMPORARY_RETRY_DELAYS_MS;
    this.tools = new SessionTools(opts, () => this.profile);
    this.profile = opts.profile ?? CLOUD_DEFAULT;
  }

  /** No seed reconstructs; a seed preserves an exact prefix. */
  seedHistory(messages: ModelMessage[], seed?: AcceptedHistorySeed & {
    continuationBinding?: string; messageOrigins?: Array<string[] | null>;
    restoreMode?: 'exact' | 'reconstructed';
  }): void {
    this.modelHistory.rewrite(messages);
    // Untagged thinking is dropped as foreign, so tag restored blocks or a resumed chat loses them.
    const seededKey = seed?.continuationBinding ?? thinkingRouteKey(this.thinkingRoute());
    for (const message of messages) if (holdsThinking(message)) tagThinkingRoute(message, seededKey);
    this.reconcileTriggerVisibility();
    // Only event-by-event origins prove a resume cut.
    const known = new Set(seed?.eventUuids ?? []);
    this.modelHistory.load(messages, seed?.messageOrigins?.length === messages.length &&
      seed.messageOrigins.every(part => part === null || part.every(uuid => known.has(uuid)))
      ? seed.messageOrigins.map(part => part ? [...part] : null)
      : messages.map(() => null));
    // Only restoreMode proves an exact prefix.
    this.legacyReopenFit = (seed?.restoreMode ?? (seed ? 'exact' : 'reconstructed')) === 'reconstructed';
    this.failedCompactionRevision = null;
    this.usageAnchor = null;
    this._contextUsedTokens = null;
    this.capture.reset(seed);
    // The ciphertext was accepted under this identity: compare on first dispatch, and keep publishing it until a
    // factory replaces it.
    this.seededContinuationBinding = seed?.continuationBinding;
    this.continuationBinding = seed?.continuationBinding;
    // Read-before-edit state and todos are never saved; a stale mtime would pass the gate.
    this.readRegistry.clear();
    this.shownImages.clear();
    this.servedReads.clear(); // G-11: the earlier Read results are not in a resumed session's view
    this.servedSkills.clear();
    this.todos.length = 0;
    this.shellCwd = null; // a resumed session starts back at the workspace root
    this.shellEnv = null; // same contract — a resumed session starts with a fresh env too
    this.externalEditsAllowed = false; // consent never survives a resume
    this.editsAllowedForChat = false;
    this.outsideCommentsAllowed = false;
    this.approvedSites.clear();
    this.adminCommandsAllowed = false;
  }

  /** A copy: publication continues while the next turn mutates history. */
  acceptedHistory(): AcceptedHistorySnapshot {
    const snapshot = this.capture.snapshot();
    return {
      revision: snapshot.revision,
      eventUuids: snapshot.eventUuids,
      transformation: snapshot.transformation,
      messages: [...this.history],
      binding: this.continuationBinding ?? this.seededContinuationBinding
        ?? `${this.binding.providerId}\u0000${this.binding.modelId}`,
      assemblyDigest: this.assemblyDigest(),
    };
  }

  /** Fingerprint of the request prefix; a mismatch refuses a restored history. Uses opts.tools, not the per-turn synced
   *  map, or installing a skill would invalidate every checkpoint. */
  assemblyDigest(): string {
    const shape = {
      system: this.systemText,
      tools: (this.opts.tools ?? []).map((t) => t.name).sort(),
      mcp: (this.opts.mcpServers ?? []).map((s) => s.id).sort(),
      maxTokens: this.opts.harness.limits?.maxTokens ?? null,
      promptVariant: this.profile.promptVariant,
      providerId: this.binding.providerId,
      modelId: this.binding.modelId,
    };
    return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
  }

  /** Never change the tool set under a running turn. */
  setMcpServers(servers: ReadyServer[] | undefined): void {
    if (this.abort) throw new Error('Tool connections cannot change during a model turn.');
    if (this.opts.mcpServers === servers) return;
    // The host reseeds before opening its send gate.
    this.stripOpenAIContinuation();
    this.continuationBinding = undefined;
    this.seededContinuationBinding = undefined;
    this.opts.mcpServers = servers;
    this.tools.mcpChanged();
    this.buildAiTools();
  }

  /** Model swap; the next turn uses it. The profile is applied only when passed. */
  setBinding(binding: ModelBinding, contextLength?: number | null, profile?: CapabilityProfile,
             pricing?: ModelPricing | null, free?: boolean): void {
    this.opts.assertReady?.();
    const changed = this.binding.providerId !== binding.providerId || this.binding.modelId !== binding.modelId;
    this.binding = binding;
    // Continuation ciphertext is bound to its backend; strip it, keep the text and tool results.
    if (changed) this.stripOpenAIContinuation();
    if (changed) this.warmup.cancel();   // it read the old model's copy
    // Only a real swap is a cache miss, not a same-model refresh.
    if (changed) {
      this.prefixMoved = true;
      this.tools.forgetSizing();
      this.usageAnchor = null;
      this._contextUsedTokens = null; this.tightenedEdgePx = null;   // the new provider may not have that cap
    }
    this.continuationBinding = undefined;
    // Only on a real change: re-applying the same model keeps the ciphertext, so its identity must stay or ChatGPT
    // replay is lost.
    if (changed) this.seededContinuationBinding = undefined;
    if (contextLength !== undefined) this.opts.contextLength = contextLength;
    if (profile) this.profile = profile;
    // Only marked: the next request shrinks pictures inside its own turn, so the switch cannot race a send.
    if (profile) this.imagesRefitPending = true;
    // `null` clears an old price; only `undefined` skips.
    if (pricing !== undefined) this.opts.pricing = pricing;
    if (free !== undefined) this.opts.free = free;
    // Persisted, so the chat shows the switch.
    if (changed) this.emitEvent('model-switch', { model: binding.modelId });
  }

  private stripOpenAIContinuation(): void {
    this.dropThinkingWhere(() => true);
  }

  /** Strips thinking from selected messages. Every strip comes through here. Only a real removal counts as a change; a
   *  no-op must not invalidate the published checkpoint. */
  private dropThinkingWhere(pred: (message: ModelMessage) => boolean): void {
    let changed = false;
    const origins: Array<string[] | null> = [];
    const messages = this.history.flatMap((message, index) => {
      if (!holdsThinking(message) || !pred(message)) {
        origins.push(this.modelHistory.origins[index] ?? null);
        return [message];
      }
      changed = true;
      const next = withoutThinkingMessage(message);
      if (!next) return [];
      origins.push(null);
      return [next];
    });
    this.modelHistory.load(messages, origins);
    // Survivors no longer match their events, so older checkpoints are stale.
    if (changed) this.capture.mutated();
  }

  // --- Keeping the model's thinking (rules in reasoning-history.ts) ---

  private thinkingRoute(): ThinkingRoute {
    return { providerType: this.profile.providerType ?? 'openai-compatible', providerId: this.binding.providerId, modelId: this.binding.modelId };
  }

  /** The identity kept thinking belongs to. */
  private continuationKey(model: LanguageModel): string {
    return openAIContinuationBinding(model) ?? thinkingRouteKey(this.thinkingRoute());
  }

  /** Kept unless the route refused it. No setting: DeepSeek and Kimi require earlier thinking on tool steps. */
  private keepsThinking(): boolean {
    return this.profile.providerType !== 'chatgpt' && !thinkingRefusedFor(thinkingRouteKey(this.thinkingRoute()));
  }

  /** Before a request, thinking from another route leaves history; ChatGPT uses its binding logic. */
  private dropForeignThinking(key: string, chatgpt: boolean): void {
    // The caller says if the model is ChatGPT, by the same binding that path keys on.
    const keep = this.keepsThinking();
    this.dropThinkingWhere(message => chatgpt
      ? thinkingRouteOf(message) !== undefined && thinkingRouteOf(message) !== key
      : !keep || thinkingRouteOf(message) !== key);
  }

  /** For the history rebuild: plain-text thinking only, on routes that read it. */
  thinkingRebuildMode(): { reasoning: 'plain' | 'plain-fill' } | undefined {
    if (!this.keepsThinking()) return undefined;
    const route = this.thinkingRoute();
    if (route.providerType !== 'openai-compatible' && route.providerType !== 'local-engine') return undefined;
    return { reasoning: /deepseek|kimi|moonshot/i.test(route.modelId) ? 'plain-fill' : 'plain' };
  }

  /** Null = use the flat message. */
  private keptAssistantMessage(step: StepResult, key: string): ModelMessage | null {
    if (!this.keepsThinking()) return null;
    const content = keptStepContent({
      responseMessages: step.rawResponseMessages ?? [], toolCalls: step.toolCalls,
      finishReason: step.finishReason, route: this.thinkingRoute(),
    });
    return content ? tagThinkingRoute({ role: 'assistant', content } as ModelMessage, key) : null;
  }

  /** The rate this session was actually priced at, plus `free`; the host prices a helper's run from it. */
  get priceCard(): { pricing: ModelPricing | null | undefined; free: boolean } {
    return { pricing: this.opts.pricing, free: this.opts.free ?? false };
  }

  /** Through emitEvent, so the parent's record is saved and shown by the normal path. */
  emitSubagentUsage(data: {
    usage: {
      inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number;
      costUsd: number | null; free: boolean;
    };
    model: string;
    parentAgentToolUseId: string;
    agentId: string;
  }): void {
    this.emitEvent('subagent-usage', data);
  }

  private get systemText(): string { return this.opts.systemPrompt ?? this.opts.harness.systemPrompt; }

  private requestSizingIdentity(): string {
    // Never mix a measured count with another model's or tool set's.
    return JSON.stringify([this.binding.providerId, this.binding.modelId, this.continuationBinding,
      this.systemText, this.profile.maxToolPresentation, this.profile.supportsVision, this.tools.signature(),
    ]);
  }

  private estimateContextTokens(): number {
    return this.requestFixedCost() + messagesTokens(this.history);
  }

  /** The status reading after a history rewrite outside a turn. Subtracts an estimate of what was removed from the
   *  measured figure; re-estimating the whole window would jump. */
  private previewReprojectedContext(estimateBefore: number | null, replacement: ModelMessage[]): number {
    const estimateAfter = this.requestFixedCost() + messagesTokens(replacement);
    const measured = this._contextUsedTokens;
    if (measured === null || estimateBefore === null) return estimateAfter;
    return Math.max(0, measured - Math.max(0, estimateBefore - estimateAfter));
  }

  private reprojectContextUsed(estimateBefore: number | null): number {
    const projected = this.previewReprojectedContext(estimateBefore, this.history);
    this.usageAnchor = null; // a rewrite cannot inherit the preceding request's prefix
    const measured = this._contextUsedTokens;
    // Never write an estimate into the field: it means "measured". Latched, it could only shrink and would stop
    // compaction for usage-silent providers.
    if (measured === null || estimateBefore === null) return projected;
    // Persisted and live events report one figure.
    this._contextUsedTokens = projected;
    return projected;
  }

  /** Null when nothing was measured, which skips the walk. */
  private rewriteBaseline(): number | null {
    return this._contextUsedTokens === null ? null : this.estimateContextTokens();
  }

  /** Priced here, at the model that ran it; the screen only sums dollars. */
  private priceSummaryUsage(u: StepUsage): StepUsage & { costUsd: number | null; free: boolean } {
    return {
      ...u,
      // `free` wins over any rate card.
      costUsd: this.opts.free ? null : costForUsage(u, this.opts.pricing),
      free: this.opts.free ?? false,
    };
  }

  /** No marker until the rewrite is durable. */
  private async commitSummaryCandidate(data: DataOf<'compact-summary'>, cut: number,
                                       sourceRevision: number): Promise<EventOf<'compact-summary'> | null> {
    const event: EventOf<'compact-summary'> = { type: 'compact-summary', sessionId: this.opts.sessionId,
      uuid: randomUUID(), timestamp: Date.now(), data };
    if (!this.opts.commitCompaction) return event;
    if (this.abort?.signal.aborted || this.capture.revision !== sourceRevision) return null;
    const resumeFromEventUuid = this.modelHistory.firstEventForCut(cut);
    const capture = this.capture.snapshot();
    const resumeIndex = resumeFromEventUuid ? capture.eventUuids.indexOf(resumeFromEventUuid) : -1;
    if (resumeIndex < 1) return null; // no known persisted prefix to cover
    try {
      return await this.opts.commitCompaction({ event, resumeFromEventUuid: resumeFromEventUuid!,
        coveredThroughEventUuid: capture.eventUuids[resumeIndex - 1],
        sourceRevision, eventUuids: capture.eventUuids });
    } catch {
      return null; // persistence failure cannot adopt or announce a candidate
    }
  }

  // Generic, so a wrong field for the type fails to compile.
  private emitEvent<T extends TranscriptEventType>(type: T, data: DataOf<T>): string {
    // Stamped strictly forward, so a late attach cannot overwrite a newer reading.
    const progress = type === 'assistant-thinking' ? (data as DataOf<'assistant-thinking'>).usageProgress : undefined;
    const timestamp = progress
      ? (this.lastUsageProgressTimestamp = Math.max(Date.now(), this.lastUsageProgressTimestamp + 1))
      : Date.now();
    if (type === 'turn-complete' || type === 'user-interrupt' || type === 'session-error') {
      this.lastUsageProgressTimestamp = Math.max(this.lastUsageProgressTimestamp, timestamp);
    }
    // TS cannot tie the generic pair to one union member.
    const event = { type, sessionId: this.opts.sessionId, uuid: randomUUID(), timestamp, data } as EventOf<T>;
    // Late attach needs the exact timestamp and uuid; cleared when the turn ends.
    if (progress) this._currentUsageProgress = event;
    if (type === 'turn-complete' || type === 'user-interrupt' || type === 'session-error') this._currentUsageProgress = null;
    this.emit('transcript-event', event);
    return event.uuid;
  }

  /** Removes "Preparing…" cards for calls announced and never made, when the turn goes on. Every step-level withdrawal
   *  comes through here. */
  private withdrawOrphanedPreparing(orphans: StepResult['pendingPreparing']): void {
    for (const prep of orphans) {
      this.emitEvent('assistant-thinking', {
        toolPreparing: { toolCallId: prep.toolCallId, toolName: prep.toolName, chars: prep.chars, cleared: true },
      });
    }
  }

  /** Rules go in as history, never into the system prompt (cache prefix). */
  private pendingPathTriggers(calls: ToolCall[]): PathTrigger[] {
    return pendingRules(calls, this.opts.triggers, this.toolByName,
      this.profile.injectionBudgetTokens, NON_PATH_SUBJECT_TOOLS,
      this.injectedTriggerIds, this.retainedTriggerMessages);
  }

  private appendPathTriggers(triggers: readonly PathTrigger[], bounded = false): void {
    deliverRules(triggers, this.profile.injectionBudgetTokens, bounded,
      this.injectedTriggerIds, this.retainedTriggerMessages, content => {
        this.modelHistory.append(markAppGenerated({ role: 'user', content }), null);
        this.capture.mutated();
      });
  }

  private injectPathTriggers(calls: ToolCall[]): void {
    this.appendPathTriggers(this.pendingPathTriggers(calls));
  }

  /** What the context panel shows. buildAiTools() is called for its sync, or a fresh session reports stale tools. No
   *  skill bodies. */
  contextInventory(): { toolNames: string[]; droppedMcpServers: string[]; skills: Array<{ id: string; description: string; scope?: 'global' | 'project' }>; skillsOffered: boolean; promptParts: Array<{ id: string; label: string; text: string }>; systemPrompt: string; presetName: string; injectionBudgetTokens: number } {
    this.buildAiTools();
    return {
      promptParts: this.opts.promptParts ?? [],
      systemPrompt: this.systemText,
      presetName: this.opts.harness.name,
      injectionBudgetTokens: this.profile.injectionBudgetTokens,
      toolNames: [...this.toolByName.keys()],
      droppedMcpServers: [...this.tools.dropped],
      skills: ((c) => c.list().map((sk) => ({ ...sk, scope: c.scopeOf?.(sk.id) })))(this.tools.scopedSkills()), // scope: the panel's Global/Project tabs sort on it (#251)
      // Small models get no Skill tool, though /name still works.
      skillsOffered: this.profile.exposeSkillCatalog && this.profile.supportsTools,
    };
  }

  /** `input` is the parsed object (pinned by the SDK contract test). */
  private assistantMessage(text: string, toolCalls: ToolCall[]): ModelMessage {
    const content: any[] = [];
    if (text) content.push({ type: 'text', text });
    for (const c of toolCalls) content.push({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: c.input });
    return { role: 'assistant', content } as ModelMessage;
  }

  private validParallelToolCall(value: unknown): ParallelToolCallMetadata | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const v = value as Record<string, unknown>;
    if (typeof v.itemId !== 'string' || typeof v.toolCallId !== 'string'
      || typeof v.toolName !== 'string' || typeof v.input !== 'string'
      || !Number.isInteger(v.index) || !Number.isInteger(v.count)
      || Number(v.index) < 0 || Number(v.count) <= Number(v.index)) return undefined;
    return {
      itemId: v.itemId, toolCallId: v.toolCallId, toolName: v.toolName,
      input: v.input, index: Number(v.index), count: Number(v.count),
    };
  }

  /** `{type:'text', value}` is the required shape; with images it becomes 'content' output. */
  private toolResultPart(call: ToolCall, text: string, images: Array<{ mediaType: string; data: Buffer; filename?: string }> = []): any {
    const providerOptions = call.parallelToolCall
      ? { openai: { parallelToolCall: call.parallelToolCall } }
      : undefined;
    if (!images.length) {
      return { type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'text', value: text }, ...(providerOptions ? { providerOptions } : {}) };
    }
    return {
      type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName,
      ...(providerOptions ? { providerOptions } : {}),
      output: {
        type: 'content',
        value: [
          { type: 'text', text },
          // Filename, or every image is labelled with the tool's name.
          ...images.map((i) => ({ type: 'file', mediaType: i.mediaType, data: { type: 'data', data: i.data }, ...(i.filename ? { filename: i.filename } : {}) })),
        ],
      },
    };
  }

  /** Oldest-first trim for the legacy reopen path only. It trims the request, not `history`, so shownImages is
   *  reconciled before returning. */
  private fitToContext(messages: ModelMessage[]): ModelMessage[] {
    // Also guards one oversized message or a bad estimate.
    const budgetTokens = this.budget().trimBudget;
    // The newest message is always kept, even over budget.
    const total0 = Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN);
    let total = total0;
    const kept: ModelMessage[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const size = messageTokens(messages[i]);   // binary-aware — see message-size.ts
      if (kept.length > 0 && total + size > budgetTokens) break;
      kept.unshift(messages[i]);
      total += size;
    }
    // The window must not start on half of a tool-call pair; providers reject it.
    while (kept.length > 0) {
      const first = kept[0];
      const isOrphanToolResult = first.role === 'tool';
      const isToolCallOpener = first.role === 'assistant' && Array.isArray(first.content)
        && first.content.some((p: any) => p && p.type === 'tool-call');
      if (isOrphanToolResult || isToolCallOpener) { kept.shift(); continue; }
      break;
    }
    // The two rules above can together leave nothing, which providers reject.
    const fitted = kept.length === 0 ? this.salvageOversizedTail(messages, budgetTokens, total0) : kept;
    this.reconcileShownImages(fitted);
    return fitted;
  }

  /** Forget images whose result is not in the trimmed window, or a re-Read says "already visible" and withholds it. */
  private reconcileShownImages(fitted: ModelMessage[]): void {
    if (this.shownImages.size === 0) return;
    const inView = new Set<string>();
    for (const m of fitted) {
      if ((m as any).role !== 'tool' || !Array.isArray((m as any).content)) continue;
      for (const part of (m as any).content) {
        if (part?.type === 'tool-result' && part.output?.type === 'content' && Array.isArray(part.output.value)
          && part.output.value.some((v: any) => v?.type === 'file')) inView.add(part.toolCallId);
      }
    }
    for (const [p, shown] of this.shownImages) if (!inView.has(shown.toolCallId)) this.shownImages.delete(p);
  }

  /** Keeps the oversized call/result pair and cuts the text; dropping the result makes the model repeat the call. */
  private salvageOversizedTail(messages: ModelMessage[], budgetTokens: number, systemTokens: number): ModelMessage[] {
    const toolIdx = messages.map((m) => m.role).lastIndexOf('tool');
    // A plain message: keep the newest.
    if (toolIdx < 0) return messages.slice(-1);

    const call = messages[toolIdx - 1];
    const hasCall = !!call && call.role === 'assistant';
    // The user turn says why the tool ran.
    let userIdx = -1;
    for (let i = (hasCall ? toolIdx - 2 : toolIdx - 1); i >= 0; i--) {
      if (messages[i].role === 'user') { userIdx = i; break; }
    }
    const head: ModelMessage[] = [];
    if (userIdx >= 0) head.push(messages[userIdx]);
    if (hasCall) head.push(call);

    // Floored so a tiny budget still leaves a readable fragment.
    const usedTokens = systemTokens + head.reduce((n, m) => n + messageTokens(m), 0);   // binary-aware
    const availableChars = Math.max(2_000, (budgetTokens - usedTokens) * APPROX_CHARS_PER_TOKEN);
    return [...head, truncateToolMessage(messages[toolIdx], availableChars)];
  }

  // A smaller span is not worth a model call.
  private static readonly MIN_SUMMARIZE_SPAN_TOKENS = 500;

  /** Set when this session moves the prompt prefix on purpose (summary, swap, /clear), so the next usage reports the
   *  miss as expected. Not on appends or resume. */
  private prefixMoved = false;

  /** One budget, so the compaction trigger never sits above the trim floor. */
  private budget() {
    // An unknown window uses the profile's assumption.
    return contextBudget({ contextLength: this.opts.contextLength ?? null, assumedWindow: this.profile.assumedContextWindow,
      maxTokens: this.maxOutputTokens });
  }

  /** Retires complete groups into a summary. A failure leaves history alone and fences this revision. */
  private async maybeCompact(model: LanguageModel, aiTools: Record<string, any>, force = false): Promise<boolean> {
    // No over-limit picture may reach the summariser or the kept tail.
    if (this.imagesRefitPending) { this.imagesRefitPending = false; await this.fitImagesToLimits(); } else this.enforceImageLimits();
    const { plan } = this.planNow();
    if (!force && plan.status === 'fits') return false;
    if (this.failedCompactionRevision === this.capture.revision) return false;
    // Choose before touching history; call/result groups decide the safe tail.
    const cut = force ? selectCompactionCut(this.history, Math.max(1, Math.floor(plan.tail / 2))) : this.compactionCut();
    if (cut <= 0) { this.failedCompactionRevision = this.capture.revision; return false; }
    const span = this.history.slice(0, cut);
    // Do not pay repeatedly for a trivial prefix.
    if (estimateTokens(span) < HarnessSession.MIN_SUMMARIZE_SPAN_TOKENS && !force) {
      this.failedCompactionRevision = this.capture.revision;
      return false;
    }
    // The kept tail stays byte-identical.
    const keep = this.history.slice(cut);
    const sourceRevision = this.capture.revision;
    let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
    this.summary.inputCannotFit = false;
    generated = await this.summary.withRetry(model, span, aiTools);
    const summary = summaryOrStandIn(generated.text, s => this.compactionCandidateFits(s, keep), span, (force || plan.replyCap <= 0) && !generated.threw && !this.interrupted && this.abort?.signal.aborted !== true);   // force = the engine itself refused the request
    if (!summary.trim() || !this.compactionCandidateFits(summary, keep)) {
      this.failedCompactionRevision = this.capture.revision;
      return false;
    }
    // Nothing says "compacted" until the host's append resolves.
    const replacement = [markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${summary}` } as ModelMessage), ...keep];
    const estimateBefore = this.rewriteBaseline();
    const contextUsedBefore = this._contextUsedTokens;
    // All unbilled summary requests, not just this one.
    const summaryUsage = this.summary.takeUsage();
    const committed = await this.commitSummaryCandidate({
      summary, autoCompaction: true, retainedFromUuid: this.modelHistory.retainedTurnStart(cut),
      contextUsedAfter: this.previewReprojectedContext(estimateBefore, replacement),
      ...(contextUsedBefore === null ? {} : { contextUsedBefore }),
      ...(summaryUsage ? { usage: this.priceSummaryUsage(summaryUsage) } : {}),
    }, cut, sourceRevision);
    if (!committed) { this.summary.restoreUsage(summaryUsage); this.failedCompactionRevision = this.capture.revision; return false; }
    this.adoptSummary(committed, replacement, cut, estimateBefore);
    this.failedCompactionRevision = null;
    return true;
  }

  /** Both compaction paths end here. History is swapped before the event goes out: listeners run synchronously and it
   *  reports the new size. */
  private adoptSummary(committed: TranscriptEvent, replacement: ModelMessage[], cut: number, estimateBefore: number | null): void {
    // What was retired is only in the summary, so nothing counts as already shown or read.
    this.shownImages.clear();
    this.servedReads.clear(); this.servedSkills.clear();
    this.modelHistory.replaceHead(replacement, cut);
    this.reconcileTriggerVisibility();
    this.reprojectContextUsed(estimateBefore);
    this.emit('transcript-event', committed);
    this.prefixMoved = true;   // the next request starts with the summary: a known full miss
    // Without recordEvent the summary is saved as a copy of its own text.
    this.modelHistory.setOrigins(0, [committed.uuid]);
    this.capture.recordEvent(committed.uuid);
    this.capture.markSummary(committed.uuid, this.modelHistory.origins[1]?.[0]);
    this.legacyReopenFit = false; // the summary ends reconstructed-prefix recovery
  }

  /** `gathered` results are not in history yet. */
  private capToolText(toolName: string, text: string, gathered: any[]): Promise<string> {
    const { plan, used } = this.planNow();
    const room = plan.trigger - used - (gathered.length ? messageTokens({ role: 'tool', content: gathered } as ModelMessage) : 0);
    return capResultAndSave(this.opts.sessionId, toolName, text, room, FIT_MORE_HINT[toolName]);
  }

  /** One number for auto summary, tool-result cut and stand-in. */
  private planNow() {
    const used = requestOccupancy({ history: this.history, identity: this.requestSizingIdentity(),
      revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    return { used, plan: planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens, estimatedInput: used }) };
  }

  private enforceImageLimits(): boolean { return this.adoptImageRewrite(fitHistoryToImageLimitsSync(this.history, this.imageLimits)); }

  /** Collapses over-limit images to a note, in memory only: a rebuild writes the same shape. */
  private collapseOversizedImages(limits: ImageLimits): boolean { return this.adoptImageRewrite(collapseOversizedImageParts(this.history, limits)); }

  private imagesRefitPending = false;   // set by a model switch; see setBinding's WHY (card #66 f3)
  /** Shrinks first. A switch mid-shrink rewrites history, so a stale result is discarded and refitted once; a Stop
   *  re-marks. */
  private async fitImagesToLimits(again = true): Promise<boolean> {
    const from = this.history, length = from.length, signal = this.abort?.signal;
    const next = await fitHistoryToImageLimits(from, this.imageLimits, this.opts.toolServices?.images, signal);
    if (signal?.aborted) { this.imagesRefitPending = true; return false; }
    if (this.history === from && from.length === length) return this.adoptImageRewrite(next);
    this.imagesRefitPending = false;
    return again ? this.fitImagesToLimits(false) : this.enforceImageLimits();
  }

  /** Set by a recovery, taken at the top of the next step. */
  private pendingStepOptions: StepOptions | undefined;

  /** A step cut at the output limit with nothing runnable: queue the recovery, or return why the turn ends. */
  private async recoverTruncation(step: StepResult, state: ReturnType<typeof newRecoveryState>, model: LanguageModel): Promise<'continue' | 'max_tokens' | 'thinking_exhausted'> {
    // Route-aware; anything it will not carry counts as signed and gets the thinking-off retry.
    const carry = carryableReasoning(step, this.thinkingRoute());
    const cut = truncationRecovery({ cutOffToolNames: step.pendingPreparing.map(p => p.toolName), maxTokens: this.maxOutputTokens,
      wroteText: !!step.text?.trim(), reasoningText: carry ?? '', reasoningSigned: (step.reasoningSigned ?? false) || carry === undefined }, state);
    if (cut.kind === 'stop') return cut.reason;
    if (cut.kind === 'retry-without-thinking') {
      // History is unchanged, only options differ. Refused if it would resend the same request.
      const retry = await this.thinkingRetryOptions(model);
      if (!retry) return 'thinking_exhausted';
      this.withdrawOrphanedPreparing(step.pendingPreparing);
      this.pendingStepOptions = retry;
      return 'continue';
    }
    this.withdrawOrphanedPreparing(step.pendingPreparing);
    // Doubling a cap already at the model's maximum is a 400.
    if (cut.kind === 'split-tool-call' && cut.boostCap) this.pendingStepOptions = { maxTokensOverride: boostedOutputCap(this.maxOutputTokens, 1, this.modelOutputMax()) };
    this.modelHistory.append(markAppGenerated({ role: 'user', content: cut.message }), null); this.capture.mutated();
    return 'continue';
  }

  /** Null = unknown. */
  private modelOutputMax(): number | null {
    const own = ['anthropic', 'openai', 'google'].includes(this.profile.providerType ?? '');
    return this.profile.modelMaxOutput ?? (own ? this.maxOutputTokens : null);
  }

  /** Null if nothing would differ from the failed request. */
  private async thinkingRetryOptions(model: LanguageModel): Promise<StepOptions | null> {
    const cap = this.opts.harness.limits?.maxTokens === undefined && this.profile.outputCap === undefined ? undefined : this.maxOutputTokens;
    const effort = await this.reasoningPolicy.retryEffort({ model, maxOutputTokens: cap });
    const opts = retryWithoutThinkingOptions(cap, this.modelOutputMax(), effort ?? null);
    const raisesCap = opts.maxTokensOverride !== undefined && opts.maxTokensOverride > this.maxOutputTokens;
    return effort === undefined && !raisesCap ? null : opts;
  }

  private adoptImageRewrite(next: ModelMessage[] | null): boolean {
    if (!next) return false;   // never swap the array for a no-op: untouched messages keep their identity
    this.modelHistory.rewrite(next);
    this.capture.mutated(); this.prefixMoved = true;
    this.shownImages.clear(); this.reconcileTriggerVisibility();
    return true;
  }

  // llama.cpp prefill progress on the same notice as the estimate, throttled to 400ms; the final reading always goes
  // through.
  private lastPrefillEmitAt = 0;
  /** Prefill progress is proof of life and must reset the watchdog, or a slow prefill is killed and restarted. */
  private rearmStallWatchdog: (() => void) | null = null;
  /** This turn already parked on a stall: later steps and retries park too instead of failing on the first-byte clock.
   *  Cleared each turn. */
  private turnEverParked = false;
  /** Set only while a step is parked, which is the race guard for Retry. */
  private resolveRetry: (() => void) | null = null;
  private lastPrefillReading: PrefillProgress | null = null; // previous reading → toReport's per-batch ETA rate
  // While a turn waits on it, its progress is the turn's.
  private readonly warmup = new LocalPrewarm();
  private warmupLast: PrefillProgress | null = null;
  private warmupWaiting = false;

  /** Reads this chat's opening into the local engine so the next request reuses it. */
  prewarm(): void {
    if (this.abort || this.opts.isSpecialistChild || this.history.at(-1)?.role === 'user') return;
    const binding = this.binding;
    this.warmup.start(async (signal) => {
      this.warmupLast = null;
      const model = await this.modelFactory(binding, {
        serialToolCalls: this.profile.constrainToolArgs && !this.profile.supportsParallelToolCalls,
        onPrefillProgress: (p) => { this.warmupLast = p; if (this.warmupWaiting) this.emitPrefillProgress(p); },
        cacheKey: this.opts.sessionId, helper: this.opts.isSpecialistChild === true,
      });
      const prefix = [...this.history];
      const tools = this.buildAiTools();
      const messages = adaptForWire(prefix, { nativeImageToolResults: this.profile.nativeImageToolResults, supportsVision: this.profile.supportsVision });
      const result = ai().streamText({ model, system: this.systemText, messages: encodeImagesForWire([...messages, { role: 'user', content: '.' }]),
        ...(Object.keys(tools).length > 0 ? { tools } : {}), maxOutputTokens: 1, abortSignal: signal, onError: () => { /* thrown below */ } });
      for await (const part of result.fullStream as AsyncIterable<any>) if (part.type === 'error') throw part.error;
      return { prefix, modelId: binding.modelId, promptTokens: messagesTokens(messages) + Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN) };
    });
  }

  private emitPrefillProgress(p: PrefillProgress): void {
    // Only meaningful before output.
    if (this.abort == null) return;
    // Re-arm before throttling, or the throttle could cause a stall.
    this.rearmStallWatchdog?.(); this.summary.rearmWatchdog?.();   // a summary request still READING is alive too (final review F6)
    // Below the re-arm on purpose.
    if (!this.profile.announcePrefill) return;
    const report = toReport(p, this.lastPrefillReading); // kept even when throttled below; other streams ignored
    this.lastPrefillReading = p;
    const isFinal = report.newProcessed >= report.newTotal;
    const now = Date.now();
    if (!isFinal && now - this.lastPrefillEmitAt < 400) return;
    this.lastPrefillEmitAt = now;
    this.emitEvent('assistant-thinking', {
      promptProcessing: {
        // New work only, so the percentage does not fall.
        promptTokens: report.newTotal,
        budgetMs: 0,
        source: this.prefillSource,
        processed: report.newProcessed,
        cached: report.cache,
        etaMs: report.etaMs,
        // The screen extrapolates the rate from it.
        timeMs: report.timeMs,
      },
    });
  }

  /** What grew the context this step. */
  private prefillSource: 'prompt' | 'tool-output' = 'prompt';

  /** /compact, unlike the automatic path: no size threshold, no `autoCompaction` flag (the screen already shows
   *  pending), and a reason on refusal. Holds `this.abort`, so Stop works and send() is refused. */
  /** Whether this chat fits a model that size: fits, needs a summary, or cannot hold even the prompt. */
  fitForWindow(contextLength: number | null | undefined): 'fits' | 'needs-summary' | 'too-small' {
    // Do not block a switch on a guessed window.
    if (contextLength == null) return 'fits';
    const base = { contextLength, assumedWindow: this.profile.assumedContextWindow, fixedCost: this.requestFixedCost(),
      summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens };
    if (planContextBudget(base).status === 'cannot-fit') return 'too-small';
    const estimatedInput = requestOccupancy({ history: this.history, identity: this.requestSizingIdentity(),
      revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    return planContextBudget({ ...base, estimatedInput }).status === 'fits' ? 'fits' : 'needs-summary';
  }

  /** `targetContextLength` sizes the kept tail for the model being switched to. */
  async compactNow(focus?: string, targetContextLength?: number): Promise<{ ok: true } | { ok: false; reason: 'turn-in-flight' | 'nothing-to-compact' | 'summary-failed' | 'interrupted' | 'cannot-fit' }> {
    this.opts.assertReady?.();
    if (this.abort) return { ok: false, reason: 'turn-in-flight' };
    // Below the guard: a running turn owns history.
    this.enforceImageLimits();
    this.abort = new AbortController();
    // A leftover Stop must not read as this summary being stopped.
    this.interrupted = false;
    const refused = this.windowRefused; this.windowRefused = false;
    try {
      const contextUsedBefore = this._contextUsedTokens;
      const cut = this.compactionCut(true, focus, targetContextLength);
      if (cut <= 0) return { ok: false, reason: 'nothing-to-compact' };
      const keep = this.history.slice(cut);
      const span = this.history.slice(0, cut);
      if (span.length === 0) return { ok: false, reason: 'nothing-to-compact' };
      const sourceRevision = this.capture.revision;
      let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
      try {
        const model = await this.modelFactory(this.binding, {
          serialToolCalls: this.profile.constrainToolArgs && !this.profile.supportsParallelToolCalls,
          onPrefillProgress: () => this.summary.rearmWatchdog?.(),   // a slow local read must not be timed out while it is progressing
          cacheKey: this.opts.sessionId, helper: this.opts.isSpecialistChild === true,
        });
        // A turn's tool set, so the summary's prefix matches the cache.
        generated = await this.summary.withRetry(model, span, this.buildAiTools(), focus);
      } catch {
        generated = { text: '', threw: true };
      }
      const summary = summaryOrStandIn(generated.text, s => this.compactionCandidateFits(s, keep, focus, targetContextLength), span,
        !this.interrupted && !generated.threw && targetContextLength === undefined && (refused || this.planNow().plan.replyCap <= 0));
      // A Stop is not a failure. `interrupted`, not the abort signal: the stall timeout aborts too.
      if (this.interrupted) return { ok: false, reason: 'interrupted' };
      if (!summary.trim()) return { ok: false, reason: 'summary-failed' };
      if (!this.compactionCandidateFits(summary, keep, focus, targetContextLength))
        return { ok: false, reason: targetContextLength === undefined ? 'summary-failed' : 'cannot-fit' };
      const estimateBeforeSummary = this.rewriteBaseline();
      const replacement = [markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${summary}` } as ModelMessage), ...keep];
      const summaryUsage = this.summary.takeUsage();   // WHY: same as maybeCompact
      const committed = await this.commitSummaryCandidate({
        summary, retainedFromUuid: this.modelHistory.retainedTurnStart(cut),
        contextUsedAfter: this.previewReprojectedContext(estimateBeforeSummary, replacement),
        ...(contextUsedBefore === null ? {} : { contextUsedBefore }),
        ...(summaryUsage ? { usage: this.priceSummaryUsage(summaryUsage) } : {}),
      }, cut, sourceRevision);
      if (!committed) { this.summary.restoreUsage(summaryUsage); return { ok: false, reason: 'summary-failed' }; }
      this.adoptSummary(committed, replacement, cut, estimateBeforeSummary);
      return { ok: true };
    } finally {
      this.abort = null;
    }
  }

  /** /clear is a barrier, not deletion: history is dropped and a `context-clear` marker stops a rebuild there. Refused
   *  mid-turn. */
  clearHistory(): { ok: true } | { ok: false; reason: 'turn-in-flight' } {
    this.opts.assertReady?.();
    if (this.abort) return { ok: false, reason: 'turn-in-flight' };
    const estimateBefore = this.rewriteBaseline();
    this.modelHistory.load([], []);
    this.reconcileTriggerVisibility();
    // The status bar must show what is left.
    const contextUsedAfter = this.reprojectContextUsed(estimateBefore);
    this.prefixMoved = true;   // the next request shares nothing with the last one — a known full miss
    // No seed: advances the revision, so earlier checkpoints are invalid.
    this.capture.reset();
    this.legacyReopenFit = false; // WHY: post-clear history is wholly live, never eligible for recovery trimming.
    // Or a re-Read says "already visible" for an image that is gone.
    this.shownImages.clear();
    this.servedReads.clear(); // G-11: same contract — the served Read results are gone with the history
    this.servedSkills.clear();
    // Emitted, so it is saved and every attached screen resets.
    this.emitEvent('context-clear', { contextUsedAfter });
    return { ok: true };
  }

  private compactionCandidateFits(summary: string, keep: ModelMessage[], focus?: string, contextLength?: number): boolean {
    const plan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: contextLength ?? this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(),
      summaryOverhead: Math.ceil(summarizePrompt(focus).length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens });
    // A finished summary may still not fit; check before changing history.
    const candidate: ModelMessage[] = [
      { role: 'user', content: `[Earlier conversation summary]\n${summary}` }, ...keep,
    ];
    return validateCompactionCandidate(plan, this.history, candidate) === 'fits';
  }

  private compactionCut(manual = false, focus?: string, targetContextLength?: number): number {
    const plan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: targetContextLength ?? this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt(focus).length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens });
    // Manual compact may go below the automatic threshold; a switch uses the target's own tail.
    const tail = manual && targetContextLength === undefined
      ? Math.min(plan.tail, Math.floor(estimateTokens(this.history) / 2)) : plan.tail;
    return selectCompactionCut(this.history, tail);
  }

  /** /skill-name: a turn like send(), but the event is `skill-invoked` so the chat shows a card. The body is saved on
   *  it for resume. */
  async runSkill(inv: { skillId: string; displayName: string; body: string; args?: string; skillPath?: string; cut?: boolean }): Promise<void> {
    this.opts.assertReady?.();
    if (!inv.cut) this.servedSkills.add(inv.skillId); // a WHOLE body is now in history: a model Skill call for it is a repeat
    const historyText = inv.args ? `${inv.body}\n\n${inv.args}` : inv.body;
    return this.beginTurn(historyText, () => this.emitEvent('skill-invoked', {
      skillId: inv.skillId, displayName: inv.displayName, args: inv.args,
      body: inv.body, skillPath: inv.skillPath,
    }), [], true);
  }

  continueTurn(): Promise<void> {
    // The same thinking and cap would hit the same wall.
    this.resumeThinkingOff = this.thinkingCutoffEnded;
    return this.beginTurn(null, () => '');
  }   // Try again / Keep going: CONTINUE_TURN_TEXT's WHY
  /** Composer text stays byte-identical so the optimistic bubble dedups. */
  async send(text: string, attachments: string[] = [], modelAttachments?: ModelAttachment[]): Promise<void> {
    // The model reads the prepared copy; `attachments` keeps the path the screen shows.
    return this.beginTurn(text, () => this.emitEvent('user-message', userMessageData(text, attachments, modelAttachments)),
      modelAttachments ?? attachments);
  }

  /** A helper's report as a real turn, marked `data.injected`. Idle boundaries only; mid-turn reports are spliced at
   *  safe gaps (spliceNotice). */
  async runNotice(text: string, meta?: InjectedMeta): Promise<void> {
    const injected = injectedLabel(meta);
    return this.beginTurn(text, () => this.emitEvent('user-message', {
      text, injected,
      // The card falls back to the text when absent.
      ...(meta ? { injectedMeta: meta } : {}),
    }), [], true);
  }

  /** spliceNotice: the same text and event as runNotice but no model turn; used after a Stop, when nothing may break
   *  the silence. */
  // Finished reports are handed over at the driver's safe gaps (after a response or tool batch), never during a
  // stream, tool run or compaction.
  private deliveryBoundary?: () => Promise<void>;
  // WARNING: session-wide. While true, any spliceNotice skips the turn-in-flight refusal; safe only because the parked
  // driver's drain is the sole caller. Await nothing slow or unrelated in it.
  private atDeliveryBoundary = false;

  setDeliveryBoundary(drain: () => Promise<void>): void { this.deliveryBoundary = drain; }

  private backgroundWorkRunning(): boolean {
    try { return /\brunning\b/i.test(this.opts.toolServices?.specialists?.listStatus(this.opts.sessionId) ?? ''); } catch { return false; }
  }

  /** True when the drain added to history (run another step). */
  private async absorbBackgroundResults(): Promise<boolean> {
    if (!this.deliveryBoundary || this.interrupted || this.abort?.signal.aborted) return false;
    const before = this.history.length;
    // History-only: no second send, no split call/result group, no step-counter reset.
    this.atDeliveryBoundary = true;
    try { await this.deliveryBoundary(); }
    finally { this.atDeliveryBoundary = false; }
    return this.history.length !== before;
  }

  async spliceNotice(text: string, meta?: InjectedMeta): Promise<void> {
    // A quiet history change obeys the startup gate too.
    this.opts.assertReady?.();
    if (this.abort && !this.atDeliveryBoundary) {
      throw new Error('HarnessSession: spliceNotice called while a turn is in flight — callers must only splice at an idle boundary.');
    }
    const injected = injectedLabel(meta);
    const uuid = this.emitEvent('user-message', { text, injected, ...(meta ? { injectedMeta: meta } : {}) });
    this.modelHistory.append(markAppGenerated({ role: 'user', content: text }), [uuid]);
    // Without recordEvent the report is copied into the private store, which fails past 64 KiB.
    this.capture.recordEvent(uuid);
  }

  /** Empty when the model cannot see images. */
  private imagePartsFor(entries: ModelAttachment[]): UserPart[] {
    if (!entries.length || !this.profile.supportsVision) return [];
    return userAttachmentParts(entries, this.imageLimits);
  }

  /** Resolves a tool's image paths under the per-turn budget and dedupe, noting each skip in the result text. `budget`
   *  is shared by the turn's calls. Vision is gated by Read and wire-adapter. */
  private resolveToolImages(
    payload: ToolResultPayload,
    budget: { count: number; bytes: number },
    toolCallId: string,
  ): { text: string; images: Array<{ path: string; mediaType: string; data: Buffer; filename: string }>; labels?: string[] } {
    const paths = payload.images ?? [];
    if (!paths.length) return { text: payload.text, images: [] };
    let text = payload.text;
    const images: Array<{ path: string; mediaType: string; data: Buffer; filename: string }> = [];
    for (const p of paths) {
      // The file may have vanished since the tool checked. Notes use the label, never a cache filename.
      const label = payload.imageLabels?.[paths.indexOf(p)] ?? path.basename(p);   // N9: a derivative keeps its ORIGINAL name
      let mtime: number;
      try { mtime = fs.statSync(p).mtimeMs; } catch {
        text += `\n[image not attached: ${label} is no longer readable]`; continue;
      }
      if (this.shownImages.get(p)?.mtime === mtime) {
        text += `\n[image not re-attached: ${label} is unchanged and already visible earlier in this conversation]`; continue;
      }
      if (budget.count >= MAX_IMAGES_PER_TURN) {
        text += `\n[image not attached: ${label} is over the ${MAX_IMAGES_PER_TURN}-images-per-turn budget — ask again next turn if you still need it]`; continue;
      }
      // Refuse an over-limit picture before it enters history: every later request would resend it.
      const img = readImageFromDisk(p, this.imageLimits);
      if (!img.ok) {
        // The same note a rebuild writes.
        if (img.reason === 'oversized') text += `\n${imageNote({ kind: 'oversized', label, width: img.width ?? 0, height: img.height ?? 0 })}`;
        else if (img.reason === 'undeliverable') text += `\n[image not attached: ${label} is not a deliverable image format]`;
        else if (img.reason === 'too-many-bytes') text += `\n[image not attached: ${label} exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB per-image size limit]`;
        else text += `\n[image not attached: ${label} could not be read]`;
        continue;
      }
      if (budget.bytes + img.data.length > MAX_IMAGE_BYTES_PER_TURN) {
        text += `\n[image not attached: ${label} is over the ${MAX_IMAGE_BYTES_PER_TURN / (1024 * 1024)} MB-per-turn image budget]`; continue;
      }
      budget.count += 1; budget.bytes += img.data.length;
      this.shownImages.set(p, { mtime, toolCallId });
      // Labelled by the original filename, not the cache name or tool name.
      images.push({ path: p, mediaType: img.mediaType, data: img.data, filename: label });
    }
    // Saved so a reopen names files the same way.
    return { text, images, ...(payload.imageLabels ? { labels: images.map((i) => i.filename) } : {}) };
  }

  private acceptUserMessage(text: string, modelPaths: ModelAttachment[], emit: () => string, appGenerated = false): void {
    appendUserHistory(text, modelPaths, emit, appGenerated, paths => this.imagePartsFor(paths),
      markAppGenerated, (message, origins) => this.modelHistory.append(message, origins), uuid => this.capture.recordEvent(uuid));
  }

  /** Restores an unclaimed head on failure. */
  private acceptReadyBusyMessage(): boolean {
    // A queued message reaches the model and disk like a sent one.
    return claimBusyMessage(this.opts.takeReadyBusyMessage, item => this.acceptUserMessage(
      item.text, item.modelAttachments ?? item.attachments, () => this.emitEvent('user-message',
        userMessageData(item.text, item.attachments, item.modelAttachments))));
  }

  /** `attachments` is what the model reads. */
  private async beginTurn(text: string | null, emit: () => string, attachments: ModelAttachment[] = [], appGenerated = false): Promise<void> {
    this.opts.assertReady?.();
    // Never overwrite the running turn's state.
    if (this.abort) {
      throw new Error('HarnessSession: a turn is already in flight — callers must serialize send()/runSkill() per session.');
    }
    this.interrupted = false; this.windowRefused = false;
    this._currentUsageProgress = null;
    this.bashOutputReadsThisTurn = 0;   // G-1 (D7): the cap is per TURN, notice turns included
    if (text !== null) this.acceptUserMessage(text, attachments, emit, appGenerated);
    else if (this.history.at(-1)?.role === 'assistant') { this.modelHistory.append(markAppGenerated({ role: 'user', content: CONTINUE_TURN_TEXT }), null); this.capture.mutated(); }
    this.abort = new AbortController();
    this.turnEverParked = false;   // cleared at the start of every turn — see field WHY
    this.lastStepPromptTokens = 0;   // a new turn always begins with a full prefill

    const startedAt = Date.now();
    const turnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, expectedRebuild: false };
    // These belong to one turn only.
    this.turnCapOverride = undefined; this.failedAttemptUsage = { inputTokens: 0, outputTokens: 0 };
    let turnReasoningTokens = 0;          // subset of turnUsage.outputTokens (usage record field `reasoningTokens`)
    const turnStepUsages: StepUsage[] = [];   // per request, so a tiered rate card is applied per request (pricing.ts costForSteps)
    let turnFailedEstimate = { inputTokens: 0, outputTokens: 0 };   // estimated usage of failed attempts, already inside turnUsage
    const foldFailedAttempts = () => {
      const f = this.takeFailedAttemptUsage();
      if (f.inputTokens === 0 && f.outputTokens === 0) return;
      turnUsage.inputTokens += f.inputTokens; turnUsage.outputTokens += f.outputTokens;
      turnFailedEstimate = { inputTokens: turnFailedEstimate.inputTokens + f.inputTokens, outputTokens: turnFailedEstimate.outputTokens + f.outputTokens };
      turnStepUsages.push({ ...f, cacheReadTokens: 0, cacheCreationTokens: 0 });
    };
    // Measured only: live progress never shows estimates.
    const measuredTurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, expectedRebuild: false };
    let allStepsMeasured = true;
    // Set once usage ships: turn-complete's emit can throw into the catch, which must not report it again.
    let usageReported = false;
    /** Usage of whole finished steps for a turn that will not reach turn-complete (Stop or error). No key when nothing
     *  was measured: zero would read as free. */
    const abandonedTurnUsage = (): { usage?: TranscriptUsage } => {
      if (usageReported) return {};
      usageReported = true;
      foldFailedAttempts();
      const anyTokens = turnUsage.inputTokens > 0 || turnUsage.outputTokens > 0
        || turnUsage.cacheReadTokens > 0 || turnUsage.cacheCreationTokens > 0;
      if (!anyTokens) return {};
      return {
        usage: {
          ...turnUsage,
          ...(turnReasoningTokens > 0 ? { reasoningTokens: turnReasoningTokens } : {}),
          costUsd: shownCostUsd(),
          free: turnFree ?? false,
        },
      };
    };
    // Price and model fixed at turn start, so a mid-stream swap cannot re-price tokens already produced.
    const turnPricing = this.opts.pricing;
    const turnFree = this.opts.free;
    const turnModelId = this.binding.modelId;
    const turnContextLength = this.opts.contextLength;   // same reason: the gauge is for the window this turn ran in
    // The provider's own bill is used only if every counted step reported one; a partial sum would look like
    // disagreement.
    let turnProviderCostUsd: number | undefined;
    let stepsCounted = 0;
    let stepsWithProviderCost = 0;
    /** The dollar figure shown: the provider's bill (plus failed attempts) when complete, else the estimate. */
    const shownCostUsd = (estimated: number | null = costForSteps(turnStepUsages, turnUsage, turnPricing)): number | null => {
      const covered = stepsCounted > 0 && stepsWithProviderCost === stepsCounted && turnProviderCostUsd !== undefined;
      const failedCost = costForUsage({ ...turnFailedEstimate, cacheReadTokens: 0, cacheCreationTokens: 0 }, turnPricing) ?? 0;
      return preferredCostUsd({ free: turnFree, providerCostUsd: covered ? turnProviderCostUsd! + failedCost : undefined, estimatedCostUsd: estimated });
    };
    const turnServedBy: string[] = []; // card #69: distinct serving companies this turn
    // Generating time only, for a true speed.
    let generationMs = 0;
    const recentCalls: string[] = [];           // doom-loop window (turn-level)
    const imageBudget = { count: 0, bytes: 0 };  // per-turn image delivery budget (spec "Budgets")
// Helpers have no step limit; root keeps its own.
    const maxSteps = this.opts.isSpecialistChild
      ? undefined
      : this.opts.harness.limits?.maxSteps;
    let stepsSinceApproval = 0;
    // A message you send mid-task restarts the "keep going?" count.
    const absorbReadyMessage = (): boolean => {
      if (!this.acceptReadyBusyMessage()) return false;
      stepsSinceApproval = 0;
      return true;
    };
    // One silent retry per run of empty steps.
    let consecutiveEmptySteps = 0;
    const recovery = newRecoveryState();   // what this turn has spent on cut-off recovery (truncation-recovery.ts)
    // Keep going after a thinking cut-off; resolved at the first step, where the model is known.
    let resumeRetryPending = this.resumeThinkingOff;
    this.pendingStepOptions = undefined;
    this.resumeThinkingOff = false; this.thinkingCutoffEnded = false;
    let stopReason = 'end_turn';
    // The only text the catch pushes to history. Reset per step.
    let partialAssistantText = '';

    try {
      // Wait for a background read of the opening rather than read it twice.
      const warm = await this.warmup.beforeTurn(this.abort.signal, () => {
        this.warmupWaiting = true;
        if (this.warmupLast) this.emitPrefillProgress(this.warmupLast);
      });
      this.warmupWaiting = false;
      if (warm && warm.modelId === this.binding.modelId && warm.prefix.every((m, i) => this.history[i] === m)) this.lastStepPromptTokens = warm.promptTokens;
      const model = await this.modelFactory(this.binding, {
        serialToolCalls: this.profile.constrainToolArgs && !this.profile.supportsParallelToolCalls,
        onPrefillProgress: (p) => this.emitPrefillProgress(p),
        cacheKey: this.opts.sessionId, helper: this.opts.isSpecialistChild === true,
      });
      const modelContinuationBinding = this.continuationKey(model);
      if (modelContinuationBinding !== this.continuationBinding) {
        // An account change shows only at the next factory: strip old ciphertext first.
        if (this.continuationBinding !== undefined) this.stripOpenAIContinuation();
        this.continuationBinding = modelContinuationBinding;
      }
      this.dropForeignThinking(modelContinuationBinding, openAIContinuationBinding(model) !== undefined);
      const aiTools = this.buildAiTools();       // {} when no tools → v0 chat path

      // Real input tokens drive the next compaction check.
      let lastInputTokens = 0;
      // The last step's prompt plus reply is the window's fill; summed turnUsage would count history once per step.
      let lastOutputTokens = 0;
      // oxlint-disable-next-line no-unreachable-loop
      turnLoop: while (true) {
        // Reset at the very top: the steer drain and compaction can throw into the catch, which would push the
        // previous step's text a second time.
        partialAssistantText = '';
        // Steers apply between steps, never cutting a tool call. History only.
        if (this.pendingSteers.length > 0) {
          for (const s of this.pendingSteers.splice(0)) {
            this.modelHistory.append({ role: 'user', content: `<steer>\n${s}\n</steer>` }, null);
            this.capture.mutated();   // history-only, exactly like an injection
          }
        }
        await this.maybeCompact(model, aiTools);
        // This request pays for any prefix move.
        if (this.prefixMoved) { turnUsage.expectedRebuild = true; this.prefixMoved = false; }
        // withRetry wraps consuming the stream: errors arrive as parts and as rejections.
        let step: StepResult;
        if (resumeRetryPending) { resumeRetryPending = false; this.pendingStepOptions = (await this.thinkingRetryOptions(model)) ?? undefined; }
        this.stepOptions = this.pendingStepOptions ?? {}; this.pendingStepOptions = undefined;   // one request's worth
        let overflowRetried = false;
        let imageRetried = false;
        let capRetried = false;
        let thinkingRetried = false;
        this.overflowOutputStarted = false;
        while (true) {
          try {
            step = await withChatGptRequest(this.opts.sessionId, this.opts.isSpecialistChild ? 'specialist' : 'chat', () => this.withRetry((registerRetraction) =>
              this.consumeStep(model, aiTools, (t) => { partialAssistantText = t; }, registerRetraction),
            ));
            // Some providers answer "length" with no output instead of an overflow error; treat it as overflow.
            if (!step.interrupted && silentOverflowKind({ finishReason: step.finishReason, inputTokens: step.usage.inputTokens,
                cacheReadTokens: step.usage.cacheReadTokens, outputTokens: step.usage.outputTokens, contextWindow: this.opts.contextLength }) === 'filled-window-no-room'
                && !overflowRetried && !step.text.trim() && step.toolCalls.length === 0) {
              this.capture.abandonAttempt(step.attempt);
              throw new SilentContextOverflow('filled-window-no-room');
            }
            break;
          } catch (err) {
            // Replay only if nothing was emitted; finished tools are never re-run.
            const replayable = !partialAssistantText && !this.overflowOutputStarted;
            // Oversized picture: collapse or shrink to the limit the provider named, retry once, and only if something
            // changed.
            const tooLarge = replayable && !imageRetried ? imageTooLarge(err) : null;
            const edge = replayable && !imageRetried ? manyImageEdgeLimit(err) : null;
            if (edge) this.tightenedEdgePx = Math.min(this.tightenedEdgePx ?? Infinity, edge);
            if ((tooLarge && (this.collapseOversizedImages({ ...this.imageLimits, maxPatches: Math.min(this.imageLimits.maxPatches, tooLarge.limitPatches) })
              || this.adoptImageRewrite(collapseLargestImageParts(this.history, tooLarge.requiredPatches, tooLarge.limitPatches))))
              || (edge && await this.fitImagesToLimits())) {
              imageRetried = true;
              this.prefixMoved = true;
              turnUsage.expectedRebuild = true;
              continue;
            }
            // Reply cap too large for account or window: retry once with the named cap, judged against the cap
            // actually sent.
            const capFix = replayable && !capRetried ? capRetryFor(err, this.requestedCap) : null;
            if (capFix) {
              capRetried = true;
              this.turnCapOverride = capFix.cap;
              log('INFO', 'HarnessSession', 'reply cap lowered after a provider refusal, retrying once', { sessionId: this.opts.sessionId, reason: capFix.reason, cap: capFix.cap });
              continue;
            }
            // Refused replayed thinking: drop it, remember the route, retry once.
            if (replayable && !thinkingRetried && thinkingRefusal(err) && this.profile.providerType !== 'chatgpt') {
              const before = this.capture.revision;
              this.dropThinkingWhere(() => true);
              // Only if history held thinking.
              if (this.capture.revision !== before) {
                rememberThinkingRefusal(thinkingRouteKey(this.thinkingRoute()));
                thinkingRetried = true;
                this.prefixMoved = true;
                turnUsage.expectedRebuild = true;
                continue;
              }
            }
            const overflow = isContextOverflow(err, this.binding.providerId, this.profile.providerType);
            if (overflowRetried || !replayable || !overflow || !await this.maybeCompact(model, aiTools, true)) { this.windowRefused = overflow; throw err; }
            overflowRetried = true;
            this.prefixMoved = true;
            turnUsage.expectedRebuild = true;
          }
        }

        lastInputTokens = step.usage.inputTokens;   // feed the NEXT compaction check
        // Count only the replayed part; dropped thinking does not fill the window.
        lastOutputTokens = contextUsedAfterStep({ ...step.usage, reasoningReplayed: step.reasoningReplayed === true }) - step.usage.inputTokens;
        // A provider reporting nothing must not overwrite a real reading with zero.
        if (lastInputTokens > 0) {
          this._contextUsedTokens = lastInputTokens + lastOutputTokens;
          this.usageAnchor = step.requestAnchor ? { ...step.requestAnchor, inputTokens: lastInputTokens } : null;
          if (!step.requestAnchor) this._contextUsedTokens = null; // fitted request: no valid prefix to project
        }

        foldFailedAttempts();   // attempts that failed before this one were billed too (plan §4)
        turnStepUsages.push(step.usage);
        turnReasoningTokens += step.usage.reasoningTokens ?? 0;
        turnUsage.inputTokens += step.usage.inputTokens;
        turnUsage.outputTokens += step.usage.outputTokens;
        turnUsage.cacheReadTokens += step.usage.cacheReadTokens;
        turnUsage.cacheCreationTokens += step.usage.cacheCreationTokens;
        if (step.measuredUsage) {
          measuredTurnUsage.inputTokens += step.measuredUsage.inputTokens;
          measuredTurnUsage.outputTokens += step.measuredUsage.outputTokens;
          measuredTurnUsage.cacheReadTokens += step.measuredUsage.cacheReadTokens;
          measuredTurnUsage.cacheCreationTokens += step.measuredUsage.cacheCreationTokens;
        }
        measuredTurnUsage.expectedRebuild = turnUsage.expectedRebuild;
        if (!step.completeMeasuredUsage) allStepsMeasured = false;
        stepsCounted++;
        if (step.providerCostUsd !== undefined) {
          stepsWithProviderCost++;
          turnProviderCostUsd = (turnProviderCostUsd ?? 0) + step.providerCostUsd;
        }
        if (step.servedBy && !turnServedBy.includes(step.servedBy)) turnServedBy.push(step.servedBy);
        generationMs += step.generationMs;

        // After a silent step keep measured counts, drop the incomplete cost.
        if (!this.opts.isSpecialistChild && !step.interrupted && (step.measuredUsage || this._currentUsageProgress)) {
          this.emitEvent('assistant-thinking', { usageProgress: {
            ...measuredTurnUsage,
            contextLength: turnContextLength ?? null,
            liveProgress: true,
            ...(step.measuredUsage && step.completeMeasuredUsage && step.measuredUsage.inputTokens > 0
              ? { contextUsedTokens: contextUsedAfterStep({ ...step.measuredUsage, reasoningTokens: step.usage.reasoningTokens, reasoningReplayed: step.reasoningReplayed === true }) } : {}),
            // Incomplete is not unpriced: omit cost; keep null for unpriced and free.
            ...(!allStepsMeasured && !turnFree && turnPricing
              ? {} : { costUsd: turnFree || !allStepsMeasured ? null : shownCostUsd(costForUsage(measuredTurnUsage, turnPricing)) }),
            free: turnFree ?? false,
            ...(stepsWithProviderCost === stepsCounted ? { providerCostUsd: turnProviderCostUsd } : {}),
          } });
        }

        // An interrupted turn never completes as turn-complete.
        if (step.interrupted || this.interrupted || this.abort.signal.aborted) {
          // A whitespace-only partial is none.
          if (step.text && step.text.trim().length > 0) {
            this.modelHistory.append({ role: 'assistant', content: step.text }, this.capture.attemptOrigins(step.attempt, true));
            this.capture.acceptAttemptText(step.attempt);
            // Now in history: a throwing emit below must not let the catch push it twice.
            partialAssistantText = '';
          } else {
            this.capture.abandonAttempt(step.attempt);   // nothing was pushed
          }
          this.emitEvent('user-interrupt', abandonedTurnUsage());
          return;
        }

        // One emptiness test for both the push and the retry, or a blank message is pushed and retried, which
        // providers reject.
        const stepHasText = !!step.text && step.text.trim().length > 0;

        let assistantOriginIndex = -1;
        if (stepHasText || step.toolCalls.length > 0) {
          // The SDK's response keeps order and signatures; otherwise the kept-thinking or flat shape.
          const response = step.responseMessages.length > 0
            ? step.responseMessages
            : [this.keptAssistantMessage(step, this.continuationKey(model)) ?? this.assistantMessage(step.text, step.toolCalls)];
          // Several SDK messages cannot be matched to deltas: fail closed.
          assistantOriginIndex = this.history.length;
          // A resume UUID must not point at reasoning the message dropped.
          const retainsReasoning = response.length === 1 && response[0].role === 'assistant' &&
            Array.isArray(response[0].content) && response[0].content.some(p => p.type === 'reasoning');
          const attemptOrigins = this.capture.attemptOrigins(step.attempt, !retainsReasoning);
          for (const message of response) this.modelHistory.append(message, response.length === 1 && response[0].role === 'assistant'
            ? [...attemptOrigins] : null);
          this.capture.acceptAttempt(step.attempt);
          // Clear now: anything below can throw into the catch, which would re-push this text.
          partialAssistantText = '';
        } else {
          // An empty step backs no message.
          this.capture.abandonAttempt(step.attempt);
        }

        // No text, no calls, orderly finish: re-ask once, or the turn ends silently. History gained nothing; a second
        // empty ends the turn. Reasoning-only counts as empty.
        const isEmptyStep =
          !step.interrupted &&
          step.toolCalls.length === 0 &&
          !stepHasText;
        // Only orderly finishes, so real stop reasons are not masked.
        const orderlyFinish = step.finishReason === undefined
          || ORDERLY_EMPTY_FINISHES.has(step.finishReason);
        if (isEmptyStep && orderlyFinish) {
          const background = await this.absorbBackgroundResults();
          if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
          // Silence while waiting on background work is a normal ending.
          if (!background && this.backgroundWorkRunning()) { stopReason = 'end_turn'; break; }
          consecutiveEmptySteps++;
          // Empty replies are re-asked once here; the costly-attempt rule is in withRetry.
          if (consecutiveEmptySteps === 1) {
            // Told it only thought, or a bare retry gets the same silence.
            if ((step.reasoningText ?? '').trim() || step.reasoningSigned) {
              this.modelHistory.append(markAppGenerated({ role: 'user', content: THOUGHT_BUT_NO_ANSWER_TEXT }), null); this.capture.mutated();
            }
            // The turn goes on, so endTurn will not reap the dead step's card.
            this.withdrawOrphanedPreparing(step.pendingPreparing);
            // The blank text also reached screen and store; drop it, or the retry's text merges with it and a resume
            // differs.
            if (step.textPartIds?.length) {
              this.emitEvent('assistant-thinking', { dropPart: { partIds: step.textPartIds } });
            }
            // Log only: no new event type.
            log('WARN', 'HarnessSession', 'empty step (no text, no tool calls) — retrying once', {
              sessionId: this.opts.sessionId, finishReason: step.finishReason ?? 'undefined',
            });
            continue turnLoop;
          }
          // A second empty is final; new input re-arms.
          if (absorbReadyMessage() || background) {
            consecutiveEmptySteps = 0;
            continue turnLoop;
          }
          stopReason = 'empty_response';
          break;
        }
        consecutiveEmptySteps = 0;   // any real step re-arms the single retry
        if (step.finishReason !== 'length') noteProgress(recovery);   // a step that got somewhere re-arms the thinking cut-off recovery

        if (step.toolCalls.length === 0) {
          const background = await this.absorbBackgroundResults();
          if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
          // Truncation is handled first: a delivered report must not skip the continue request.
          if (absorbReadyMessage()) continue turnLoop;   // a ready human message still wins, as before
          if (step.finishReason === 'length') {
            const cut = await this.recoverTruncation(step, recovery, model);
            if (cut === 'continue') continue turnLoop;
            if (!background) {
              stopReason = cut; this.thinkingCutoffEnded = cut === 'thinking_exhausted';
              break;
            }
          }
          if (background) continue turnLoop;
          stopReason = mapStopReason(step.finishReason);
          break;
        }

        // All tool-use events first, then execution: saved order must match the step-grouped history, or a rebuild
        // splits one step into several. Orphaned cards are withdrawn before live ones go up.
        this.withdrawOrphanedPreparing(step.pendingPreparing);

        for (const call of step.toolCalls) {
          // Lets the store cite the transcript instead of copying.
          const uuid = this.emitEvent('tool-use', { toolUseId: call.toolCallId, toolName: call.toolName, toolInput: call.input });
          this.capture.recordEvent(uuid);
          if (assistantOriginIndex >= 0) this.modelHistory.addOrigin(assistantOriginIndex, uuid);
        }

        // Back-to-back safe lookups start together; each result is handled at its own index, so order and history
        // match serial runs.
        const resultParts: any[] = [];
        const resultOrigins: string[] = [];
        const recordResult = (uuid: string): void => { this.capture.recordEvent(uuid); resultOrigins.push(uuid); };
        type Settled = { ok: true; value: Awaited<ReturnType<HarnessSession['runOneTool']>> } | { ok: false; error: unknown };
        const started = new Map<number, Promise<Settled>>();
        // Settle, not reject, or a later failure is "unhandled".
        const startTool = (call: ToolCall): Promise<Settled> =>
          this.runOneTool(call, recentCalls).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        // A discarded sibling may have marked a Read "served"; forget it, and again when it settles (Read ignores
        // abort).
        const forgetDiscardedReads = (from: number): void => {
          const later = [...started.entries()].filter(([j]) => j > from).map(([, p]) => p);
          if (later.length === 0) return;
          this.servedReads.clear();
          void Promise.allSettled(later).then(() => this.servedReads.clear());
        };
        for (let i = 0; i < step.toolCalls.length; i++) {
          const call = step.toolCalls[i];
          if (!started.has(i) && CONCURRENT_SAFE_TOOLS.has(call.toolName) && !this.interrupted && !this.abort.signal.aborted) {
            // A repeat ends the run, or two "stuck?" cards open at once.
            const seen = new Set<string>();
            for (let j = i; j < step.toolCalls.length && j - i < MAX_CONCURRENT_LOOKUPS && CONCURRENT_SAFE_TOOLS.has(step.toolCalls[j].toolName); j++) {
              const sig = `${step.toolCalls[j].toolName}:${stableJson(step.toolCalls[j].input)}`;
              if (seen.has(sig)) break;
              seen.add(sig);
              started.set(j, startTool(step.toolCalls[j]));
            }
          }
          if ((call.toolName === 'Write' || call.toolName === 'Edit') &&
              !this.interrupted && !this.abort.signal.aborted) {
            const newlyRelevant = this.pendingPathTriggers([call]);
            if (newlyRelevant.length) {
              // New rules are shown once, then the model decides again, even if shortened to fit.
              supersedeToolGroup(step.toolCalls, i, resultParts, resultOrigins,
                data => this.emitEvent('tool-result', data), (rem, text) => this.toolResultPart(rem, text),
                uuid => this.capture.recordEvent(uuid), (parts, origins) => {
                  this.modelHistory.append({ role: 'tool', content: parts }, origins);
                }, calls => this.injectPathTriggers(calls),
                'Not run: newly applicable project instructions need review before changing this file.',
                () => {
                  if (!this.interrupted && !this.abort?.signal.aborted)
                    this.appendPathTriggers(newlyRelevant.filter(t => !this.injectedTriggerIds.has(t.id)), true);
                });
              if (this.interrupted || this.abort.signal.aborted) {
                this.emitEvent('user-interrupt', abandonedTurnUsage());
                return;
              }
              await this.absorbBackgroundResults();
              if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
              absorbReadyMessage(); // ready human correction precedes replan
              continue turnLoop;
            }
          }
          let payload: ToolResultPayload | 'interrupted' | EndTurnResult;
          try {
            const pre = started.get(i);
            if (pre) {
              const settled = await pre;
              if (!settled.ok) throw settled.error;   // same catch as a serial throw
              payload = settled.value;
            } else {
              payload = await this.runOneTool(call, recentCalls);
            }
          } catch (err) {
            if (!(err instanceof PermissionCallbackFailure)) {
              // Never leave a call unanswered.
              payload = unexpectedToolThrowResult(err, call.toolName, this.interrupted || !!this.abort?.signal.aborted);
              if (payload !== 'interrupted') log('ERROR', 'HarnessSession', 'a tool call threw outside its own error handling', { sessionId: this.opts.sessionId, toolName: call.toolName, error: String(err) });
            } else {
            // A failed permission lookup is neither approval nor refusal; answer the whole group first.
            const failure = `Permission check failed: ${describeProviderError(err.cause)}`;
            const remaining = finalizeRemainingCalls(step.toolCalls, i,
              j => j === i ? failure : 'Not run: an earlier permission check failed.',
              (rem, text) => this.emitEvent('tool-result', {
                toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true,
              }), (rem, text) => this.toolResultPart(rem, text));
            for (const origin of remaining.origins) recordResult(origin);
            resultParts.push(...remaining.parts);
            this.modelHistory.append({ role: 'tool', content: resultParts }, [...resultOrigins]);
            forgetDiscardedReads(i);
            throw err;
            }
          }
          if (payload === 'interrupted') {
            // Back-fill every unstarted call or the next request is rejected.
            const canceled = finalizeRemainingCalls(step.toolCalls, i, () => CANCELED_TOOL_TEXT,
              (rem, text) => this.emitEvent('tool-result', { toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true }),
              (rem, text) => this.toolResultPart(rem, text));
            canceled.origins.forEach(recordResult);
            resultParts.push(...canceled.parts);
            forgetDiscardedReads(i);
            this.modelHistory.append({ role: 'tool', content: resultParts }, [...resultOrigins]);
            this.emitEvent('user-interrupt', abandonedTurnUsage());
            return;
          }
          // A dismissed question ends the turn, with results for all calls.
          if ('kind' in payload) {
            const dismissed = finalizeRemainingCalls(step.toolCalls, i,
              j => j === i ? payload.payload.text : NOT_RUN_TOOL_TEXT,
              (rem, text) => this.emitEvent('tool-result', { toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true }),
              (rem, text) => this.toolResultPart(rem, text));
            dismissed.origins.forEach(recordResult);
            resultParts.push(...dismissed.parts);
            this.modelHistory.append({ role: 'tool', content: resultParts }, [...resultOrigins]);
            stopReason = DISMISSED_STOP_REASON;
            break turnLoop;
          }
          // Capped here, before history and transcript, so all see the same text.
          const roomText = await this.capToolText(call.toolName, payload.text, resultParts);
          // A cut Read was not served; forget it so a repeat re-reads.
          if (call.toolName === 'Read' && roomText !== payload.text) {
            const fp = (call.input as { file_path?: unknown } | undefined)?.file_path;
            if (typeof fp === 'string') {
              const prefix = `${canonicalize(fp, this.opts.cwd)}|`;
              for (const key of [...this.servedReads.keys()]) if (key.startsWith(prefix)) this.servedReads.delete(key);
            }
          }
          const delivered = this.resolveToolImages({ ...payload, text: roomText }, imageBudget, call.toolCallId);
          // Exactly the text the model got.
          recordResult(this.emitEvent('tool-result', {
            toolUseId: call.toolCallId, toolName: call.toolName,
            toolResult: delivered.text, isError: payload.isError ?? false,
            ...(payload.structuredPatch ? { structuredPatch: payload.structuredPatch } : {}),
            // Paths only.
            ...(delivered.images.length ? { images: delivered.images.map((i) => i.path) } : {}),
            // Reopen needs the original names.
            ...(delivered.labels && delivered.images.length ? { imageLabels: delivered.labels } : {}),
          }));
          resultParts.push(this.toolResultPart(call, delivered.text, delivered.images));
        }
        this.modelHistory.append({ role: 'tool', content: resultParts }, [...resultOrigins]);
        // After the results, before the next step.
        this.injectPathTriggers(step.toolCalls);
        await this.absorbBackgroundResults();
        if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }

        // A message sent mid-task is read after the whole batch runs.
        if (this.interrupted || this.abort.signal.aborted || !absorbReadyMessage()) stepsSinceApproval++;
        // A budget stop is a permission ask; anything but allow ends the turn.
        if (maxSteps !== undefined && stepsSinceApproval >= maxSteps) {
          const d = await this.opts.askUser?.({ sessionId: this.opts.sessionId, toolName: 'max_steps', toolInput: { steps: stepsSinceApproval }, denyListed: false });
          if (d?.behavior === 'canceled') { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
          if (d?.behavior !== 'allow') { stopReason = 'max_steps'; break turnLoop; }
          stepsSinceApproval = 0;
        }
      }

      const seconds = Math.max((generationMs || (Date.now() - startedAt)) / 1000, 0.001);
      // Our estimate; the shown figure prefers the provider's.
      const costUsd = turnFree ? null : costForSteps(turnStepUsages, turnUsage, turnPricing);
      const providerCostUsd = stepsCounted > 0 && stepsWithProviderCost === stepsCounted
        ? turnProviderCostUsd
        : undefined;
      usageReported = true;   // whatever happens after this, these tokens are reported
      this.emitEvent('turn-complete', {
        // The model that ran the turn, not one swapped in mid-stream.
        model: turnModelId,
        stopReason,
        usage: {
          ...turnUsage,
          ...(turnReasoningTokens > 0 ? { reasoningTokens: turnReasoningTokens } : {}),
          tokensPerSecond: Math.round(turnUsage.outputTokens / seconds),
          contextLength: turnContextLength ?? null,
          // The window's fill, not the turn's sum; estimated if the provider reports nothing.
          contextUsedTokens: lastInputTokens > 0
            ? lastInputTokens + lastOutputTokens
            : this.estimateContextTokens(),
          costUsd: shownCostUsd(costUsd),
          // Free and unpriced are different facts; never claim free unproven.
          free: turnFree ?? false,
          // No key rather than $0.
          ...(providerCostUsd === undefined ? {} : { providerCostUsd }),
          ...(turnServedBy.length ? { servedBy: turnServedBy } : {}),
        },
      });
    } catch (err: any) {
      // The one acceptance made outside the loop; same emptiness rule.
      if (partialAssistantText.trim()) {
        this.modelHistory.append({ role: 'assistant', content: partialAssistantText }, this.lastAttempt === undefined ? null : this.capture.attemptOrigins(this.lastAttempt, true));
        if (this.lastAttempt !== undefined) this.capture.acceptAttemptText(this.lastAttempt);
      } else if (this.lastAttempt !== undefined) {
        this.capture.abandonAttempt(this.lastAttempt);
      }
      // A callback's AbortError is not a user Stop.
      const failure = err instanceof PermissionCallbackFailure ? err.cause : err;
      if (this.interrupted || this.abort?.signal.aborted || (!(err instanceof PermissionCallbackFailure) && err?.name === 'AbortError')) {
        this.emitEvent('user-interrupt', abandonedTurnUsage());
      } else {
        const sorted = logTurnFailure(this.opts.sessionId, failure); // WHY model-load first (card #333 round 3): classifyProviderError named the router's bare 500 by its HTTP-level
        // A load failure keeps its own code for the card.
        const errorCode = sorted.kind === 'model-load' ? sorted.code : (classifyProviderError(failure) ?? (sorted.code !== 'unknown' ? sorted.code : undefined));
        this.emitEvent('session-error', { text: describeProviderError(failure), ...(errorCode ? { errorCode } : {}), errorKind: sorted.kind, ...abandonedTurnUsage() });
      }
    } finally {
      this._currentUsageProgress = null;
      this.abort = null;
    }
  }

  /** Consumes one step's stream; throws on an error part (→ withRetry). `reportPartial` feeds the catch. */
  private async consumeStep(
    model: LanguageModel,
    aiTools: Record<string, any>,
    reportPartial: (text: string) => void,
    registerRetraction: (retract: () => void) => void,
  ): Promise<StepResult> {
    // Only the first attempt may retry a silent stall by itself; a stall after output, or after this turn has parked,
    // parks for a manual Retry, which may loop any number of times.
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.runStreamOnce(model, aiTools, reportPartial, attempt === 0, registerRetraction);
      if (outcome !== STALL_RETRY) return outcome;
      // Clear the stall warning back to plain "Thinking".
      this.emitEvent('assistant-thinking', {});
    }
  }

  /** One stream attempt under an inactivity watchdog. STALL_RETRY means re-run; StreamStallError means it cannot be
   *  retried. */
  private async runStreamOnce(
    model: LanguageModel,
    aiTools: Record<string, any>,
    reportPartial: (text: string) => void,
    isFirstAttempt: boolean,
    registerRetraction: (retract: () => void) => void,
  ): Promise<StepResult | typeof STALL_RETRY> {
    // Delta uuids stay provisional until the step's fate is known.
    const attempt = this.capture.beginAttempt();
    this.lastAttempt = attempt;
    // Only a legacy reopen after a failed summary trims the accepted prefix.
    let fittedHistory = this.legacyReopenFit && this.summary.inputCannotFit && this.failedCompactionRevision === this.capture.revision
      ? this.fitToContext(this.history) : this.history;
    const estimatedInput = requestOccupancy({ history: fittedHistory, identity: this.requestSizingIdentity(),
        revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    const requestPlan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      // A recovery may ask a bigger cap for this request; never resend one the provider refused.
      maxTokens: this.requestedCap,
      // The reply cap uses the same occupancy as the pre-request gate.
      estimatedInput });
    // Typed, so it shows the same 'too-long' card as the engine's refusal.
    if (requestPlan.replyCap <= 0)
      throw new ContextCannotFitError();
    const streamArgs: any = {
      model,
      system: this.systemText,
      // Wire adaptation per request, so a model switch never sends content the new model cannot take.
      messages: adaptForWire(fittedHistory, {
        nativeImageToolResults: this.profile.nativeImageToolResults,
        supportsVision: this.profile.supportsVision,
      }),
      // Same reserve as the fit, so a reply cannot overflow it.
      maxOutputTokens: this.opts.harness.limits?.maxTokens === undefined && this.profile.outputCap === undefined ? undefined : requestPlan.replyCap,
      abortSignal: this.abort!.signal,
      // Retries belong only to withRetry: the SDK's own ignore Retry-After, multiply requests and hide cost.
      maxRetries: 0,
      // The SDK's default onError dumps headers (cookies included); log one line. The error still arrives as a part.
      onError: ({ error }: { error: unknown }) => {
        console.error(`[harness] stream error: ${describeProviderError(error)}`);
      },
    };
    // No tools: no tool plumbing at all.
    if (Object.keys(aiTools).length > 0) streamArgs.tools = aiTools;
    // Account ownership can change between steps.
    const chatGptBinding = openAIContinuationBinding(model);
    const dispatchBinding = this.continuationKey(model);
    if (dispatchBinding !== this.continuationBinding) {
      if (this.continuationBinding !== undefined) this.stripOpenAIContinuation();
      this.continuationBinding = dispatchBinding;
      fittedHistory = this.legacyReopenFit && this.summary.inputCannotFit && this.failedCompactionRevision === this.capture.revision
        ? this.fitToContext(this.history) : this.history;
      streamArgs.messages = adaptForWire(fittedHistory, {
        nativeImageToolResults: this.profile.nativeImageToolResults,
        supportsVision: this.profile.supportsVision,
      });
    }
    // A trimmed request cannot anchor the untrimmed history.
    const requestAnchor = streamArgs.messages.length === this.history.length
      && streamArgs.messages.every((m: ModelMessage, i: number) => m === this.history[i])
      ? { history: [...this.history], revision: this.capture.revision,
          identity: this.requestSizingIdentity(), fixedCost: this.requestFixedCost() }
      : undefined;
    // Auto sends no level but asks for summaries. A recovery's per-step level wins.
    const stepOverride = this.stepOptions.stepEffortOverride;
    const reasoningOptions = await this.reasoningPolicy.optionsFor({ model, maxOutputTokens: streamArgs.maxOutputTokens, stepEffortOverride: stepOverride });
    if (Object.keys(reasoningOptions).length > 0) streamArgs.providerOptions = reasoningOptions;
    // Anthropic sends max_tokens = reply cap + thinking budget and refuses if that exceeds the room (or a
    // provider-named cap), so the cap gives up the budget's share. Never below half.
    const anthropicBudget = (reasoningOptions as any)?.anthropic?.thinking?.budgetTokens;
    if (typeof anthropicBudget === 'number' && typeof streamArgs.maxOutputTokens === 'number') {
      const room = Math.min(requestPlan.contextLength - estimatedInput - requestPlan.margin, this.turnCapOverride ?? Infinity);
      if (streamArgs.maxOutputTokens + anthropicBudget > room) streamArgs.maxOutputTokens = Math.max(1, room - anthropicBudget);
    }
    const result = ai().streamText({ ...streamArgs, messages: encodeImagesForWire(streamArgs.messages) });  // WHY: base64 once per image, not per step in the SDK; streamArgs.messages stays Buffers for the anchor/token checks

    let assistantText = '';
    let reasoningText = '';
    // Only the provider knows whether thinking is signed.
    let reasoningSigned = !!chatGptBinding;
    let outputChars = 0;
    const toolCalls: ToolCall[] = [];
    let interrupted = false;
    // After any output a retry would duplicate, so a later stall must not re-run.
    let emittedAny = false;

    // Raced against abort: a stream that ignores it would hang `for await` forever.
    const iterator = (result.fullStream as AsyncIterable<any>)[Symbol.asyncIterator]();
    const abortSignal = this.abort!.signal;
    // The turn's signal outlives the step; remove the listener in finally.
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<'aborted'>((resolve) => {
      if (abortSignal.aborted) resolve('aborted');
      else {
        onAbort = () => resolve('aborted');
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });

    // Watchdog: a warning after silence, then 'stall'. Re-armed on every real chunk.
    const warnMs = this.opts.stallWarningMs ?? STALL_WARNING_MS;
    const countdownMs = this.opts.stallCountdownMs ?? STALL_RETRY_COUNTDOWN_MS;
    // Before the first chunk the model is reading the prompt, which can take minutes locally. Use messagesTokens:
    // stringifying image bytes inflates hugely.
    const promptTokens = messagesTokens(streamArgs.messages as ModelMessage[])
      + Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN);
    // Only the new part is prefilled (cached prefix); a shrunk total means a full prefill.
    const newTokens = this.lastStepPromptTokens > 0 && promptTokens >= this.lastStepPromptTokens
      ? promptTokens - this.lastStepPromptTokens
      : promptTokens;
    this.lastStepPromptTokens = promptTokens;
    // The budget scales on the total: cache reuse is optimistic.
    const firstChunkMs = this.opts.prefillWarningMs ?? this.opts.stallWarningMs ?? prefillBudgetMs(promptTokens);
    // After a tool call the new content is the tool output, not "your prompt".
    const lastMsg = (streamArgs.messages as ModelMessage[])[streamArgs.messages.length - 1];
    const source: 'prompt' | 'tool-output' = lastMsg?.role === 'tool' ? 'tool-output' : 'prompt';
    this.prefillSource = source;
    this.lastPrefillEmitAt = 0;   // fresh throttle window per step
    let sawFirstChunk = false;
    let firstChunkAt = 0;   // when generation actually began (see StepResult.generationMs)
    // Billed only once output was produced; an error before that is a refusal.
    this.attemptSpend = () => sawFirstChunk && outputChars > 0
      ? { inputTokens: promptTokens, outputTokens: Math.ceil(outputChars / APPROX_CHARS_PER_TOKEN) } : null;
    let warned = false;
    let parked = false;
    let stageTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveStall: (v: 'stall') => void;
    const stallPromise = new Promise<'stall'>((resolve) => { resolveStall = resolve; });
    // Separate from abort: Retry must not end the turn.
    let signalRetry!: () => void;
    const retryPromise = new Promise<'retry'>((resolve) => { signalRetry = () => resolve('retry'); });
    const armWatchdog = () => {
      clearTimeout(stageTimer);
      stageTimer = setTimeout(() => {
        warned = true;
        // Silent re-run only on the first attempt with nothing countable streamed (argument fragments do not count).
        const willRetry = !emittedAny && isFirstAttempt;
        this.emitEvent('assistant-thinking', { stallWarning: { retryInMs: countdownMs, willRetry } });
        stageTimer = setTimeout(() => {
          // Park (leave the reader open, keep listening) when not auto-retrying and this attempt streamed or the turn
          // parked before. A never-started first attempt still errors. Never for a helper: it has no card, so it would
          // hang its parent.
          if (!this.opts.isSpecialistChild && (sawFirstChunk || this.turnEverParked) && !willRetry) {
            parked = true;
            this.turnEverParked = true;
            this.resolveRetry = signalRetry;
            this.emitEvent('assistant-thinking', { stalled: true });
            return;
          }
          resolveStall('stall');
        }, countdownMs);
      }, sawFirstChunk ? warnMs : firstChunkMs);
    };
    this.rearmStallWatchdog = armWatchdog;
    // Local engines only, on the new tokens: say the model is reading rather than hung.
    if (this.profile.announcePrefill && newTokens >= PROMPT_PROCESSING_NOTICE_TOKENS) {
      this.emitEvent('assistant-thinking', {
        promptProcessing: { promptTokens: newTokens, budgetMs: firstChunkMs, source },
      });
    }
    armWatchdog();

    // Fresh per attempt; display only.
    const preparing = new Map<string, { toolName: string; chars: number; lastEmitAt: number }>();
    // A manual Retry removes these.
    const emittedPartIds = new Set<string>();
    const textPartIds = new Set<string>();
    // Only a retry erases an attempt, on every surface.
    const retractAttempt = () => {
      reportPartial('');
      for (const [prepId, entry] of preparing) {
        this.emitEvent('assistant-thinking', {
          toolPreparing: { toolCallId: prepId, toolName: entry.toolName, chars: entry.chars, cleared: true },
        });
      }
      if (emittedPartIds.size > 0) {
        this.emitEvent('assistant-thinking', { dropPart: { partIds: [...emittedPartIds] } });
      }
      this.capture.abandonAttempt(attempt);
    };
    registerRetraction(retractAttempt);

    try {
      while (true) {
        const nextPromise = iterator.next();
        const chunk = await Promise.race([nextPromise, abortPromise, stallPromise, retryPromise]);
        if (chunk === 'aborted') {
          // Swallow the late rejection and release the reader.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          this.interrupted = true;
          interrupted = true;
          break;
        }
        if (chunk === 'retry') {
          // Same teardown as the stall path.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          this.resolveRetry = null;
          retractAttempt();
          return STALL_RETRY;
        }
        if (chunk === 'stall') {
          // Swallow rejections nothing awaits.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          if (!emittedAny && isFirstAttempt) {
            retractAttempt();   // the re-run starts this step over
            return STALL_RETRY;
          }
          // A model that never started has not "stopped responding".
          throw new StreamStallError(
            (sawFirstChunk ? warnMs : firstChunkMs) + countdownMs,
            sawFirstChunk ? 'streaming' : 'prefill',
            promptTokens,
          );
        }
        if (chunk.done) break;
        // The first real chunk ends prefill. The SDK's synthetic `start` parts do not count, or the prefill budget
        // never applies.
        if (chunk.value?.type !== 'start' && chunk.value?.type !== 'start-step') {
          // Generation starts here.
          if (!sawFirstChunk) firstChunkAt = Date.now();
          sawFirstChunk = true;
        }
        if (warned || parked) {
          warned = false;
          parked = false;
          this.resolveRetry = null;
          this.emitEvent('assistant-thinking', {});
        }
        armWatchdog();
        const part = chunk.value;
        switch (part.type) {
          case 'text-delta': {
            const t = deltaText(part);
            if (!t) break;
            emittedAny = true;
            this.overflowOutputStarted = true;
            assistantText += t; outputChars += t.length;
            reportPartial(assistantText);
            emittedPartIds.add(part.id ?? 'text-0');
            textPartIds.add(part.id ?? 'text-0');
            this.capture.recordAttemptEvent(
              attempt, this.emitEvent('assistant-text', { text: t, partId: part.id ?? 'text-0' }), 'text');
            break;
          }
          case 'reasoning-delta': {
            if (reasoningMetadataIsSigned(part.providerMetadata)) reasoningSigned = true;
            const t = deltaText(part);
            if (!t) break;
            reasoningText += t;
            emittedAny = true;
            this.overflowOutputStarted = true;
            outputChars += t.length;
            // Reasoning path; without text it is only a heartbeat.
            emittedPartIds.add(part.id ?? 'reasoning-0');
            // Heartbeats are never persisted.
            this.capture.recordAttemptEvent(
              attempt, this.emitEvent('assistant-thinking', { text: t, partId: part.id ?? 'reasoning-0' }), 'reasoning');
            break;
          }
          case 'tool-input-start': {
            // Emitted unthrottled so the card appears at once. Here the call id is `id`, matching the later
            // toolCallId.
            const prepId = typeof part.id === 'string' ? part.id : '';
            const prepName = typeof part.toolName === 'string' ? part.toolName : '';
            if (!prepId || !prepName) break;
            preparing.set(prepId, { toolName: prepName, chars: 0, lastEmitAt: Date.now() });
            this.emitEvent('assistant-thinking', {
              toolPreparing: { toolCallId: prepId, toolName: prepName, chars: 0 },
            });
            break;
          }
          case 'tool-input-delta': {
            // Fragments are only counted. Not emittedAny: a stall mid-arguments must stay retryable.
            const deltaId = typeof part.id === 'string' ? part.id : '';
            const entry = preparing.get(deltaId);
            if (!entry) break;
            entry.chars += typeof part.delta === 'string' ? part.delta.length : 0;
            const nowMs = Date.now();
            if (nowMs - entry.lastEmitAt < TOOL_PREPARING_EMIT_MS) break;
            entry.lastEmitAt = nowMs;
            this.emitEvent('assistant-thinking', {
              toolPreparing: { toolCallId: deltaId, toolName: entry.toolName, chars: entry.chars },
            });
            break;
          }
          case 'tool-call': {
            // `input` is already parsed.
            emittedAny = true;
            this.overflowOutputStarted = true;
            const rawParallel = (part.providerMetadata ?? part.providerOptions)?.openai?.parallelToolCall;
            const parallelToolCall = this.validParallelToolCall(rawParallel);
            toolCalls.push({
              toolCallId: part.toolCallId, toolName: part.toolName, input: part.input,
              ...(parallelToolCall ? { parallelToolCall } : {}),
            });
            break;
          }
          case 'abort':
            // The SDK may report a Stop as an 'abort' part.
            this.interrupted = true;
            interrupted = true;
            break;
          case 'error':
            this.overflowOutputStarted ||= emittedAny;
            // `.error` is often a plain object: copy its fields, or it becomes "[object Object]" and loses statusCode.
            throw part.error instanceof Error
              ? part.error
              : (part.error && typeof part.error === 'object'
                ? Object.assign(new Error(), part.error as object)
                : new Error(String(part.error)));
        }
      }
    } finally {
      clearTimeout(stageTimer);
      if (onAbort) abortSignal.removeEventListener('abort', onAbort);
      // Late progress must not re-arm a finished step.
      this.rearmStallWatchdog = null;
      // A late Retry click is a no-op.
      this.resolveRetry = null;
      // `done` breaks before the clear above, so clear a parked card here on every exit.
      if (parked) this.emitEvent('assistant-thinking', {});
    }

    if (interrupted || this.interrupted || abortSignal.aborted) {
      // Never await usage after an interrupt: it may never settle.
      return { text: assistantText, toolCalls, responseMessages: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }, finishReason: undefined, interrupted: true, generationMs: firstChunkAt ? Date.now() - firstChunkAt : 0, pendingPreparing: [], attempt };
    }

    const usage = await result.usage;
    const providerMetadata = await result.providerMetadata;
    const providerCostUsd = providerCostFromMetadata(providerMetadata);
    const servedBy = servedByFromMetadata(providerMetadata);
    const finishReason = await result.finishReason;
    const reasoningTokens = usage?.outputTokenDetails?.reasoningTokens;
    // If the account changed mid-stream, its ids, ciphertext and calls are not reused.
    const acceptanceBinding = this.continuationKey(model);
    const sdkResponseMessages = chatGptBinding && acceptanceBinding === dispatchBinding
      ? (await result.response).messages as ModelMessage[]
      : [];
    // Other routes need the raw reasoning blocks; a failed read means nothing to keep.
    let rawResponseMessages: ModelMessage[] = [];
    if (!chatGptBinding && acceptanceBinding === dispatchBinding) {
      try { rawResponseMessages = (await result.response).messages as ModelMessage[]; } catch { /* benign: a failed read only means this step keeps no thinking; the step itself already succeeded */ }
    }
    const responseMessages = openAIContinuationMessages(sdkResponseMessages, reasoningTokens);
    // Keep the SDK's metadata on calls and results, so Responses can rebuild the group.
    const responseParts = responseMessages.flatMap(message => Array.isArray(message.content) ? message.content as any[] : []);
    for (const call of toolCalls) {
      const part = responseParts.find(candidate => candidate?.type === 'tool-call' && candidate.toolCallId === call.toolCallId);
      const parallel = this.validParallelToolCall(part?.providerOptions?.openai?.parallelToolCall);
      if (parallel) call.parallelToolCall = parallel;
    }
    if (acceptanceBinding !== this.continuationBinding) {
      if (this.continuationBinding !== undefined) this.stripOpenAIContinuation();
      this.continuationBinding = acceptanceBinding;
    }
    // Completed cards keep their id, so filter them out.
    const pendingPreparing = [...preparing]
      .filter(([prepId]) => !toolCalls.some((c) => c.toolCallId === prepId))
      .map(([prepId, entry]) => ({ toolCallId: prepId, toolName: entry.toolName, chars: entry.chars }));
    const cacheTokens = cacheTokensForStep(usage, providerMetadata);
    const hasMeasuredUsage = usage?.inputTokens != null || usage?.outputTokens != null
      || usage?.inputTokenDetails?.cacheReadTokens != null || usage?.inputTokenDetails?.cacheWriteTokens != null
      || cacheTokens.cacheReadTokens > 0 || cacheTokens.cacheCreationTokens > 0;
    return {
      text: assistantText,
      toolCalls,
      requestAnchor,
      responseMessages,
      rawResponseMessages,
      pendingPreparing,
      textPartIds: [...textPartIds],
      reasoningText,
      reasoningSigned,
      usage: {
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? Math.ceil(outputChars / APPROX_CHARS_PER_TOKEN),
        ...cacheTokens,
        ...(typeof reasoningTokens === 'number' && reasoningTokens > 0 ? { reasoningTokens } : {}),
      },
      // Thinking counts only if it is sent back, by either path.
      reasoningReplayed: carriesReasoning(responseMessages) || (this.keepsThinking() && carriesReasoning(rawResponseMessages ?? [])),
      ...(hasMeasuredUsage ? { measuredUsage: {
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        ...cacheTokens,
      } } : {}),
      completeMeasuredUsage: usage?.inputTokens != null && usage?.outputTokens != null,
      finishReason,
      interrupted: false,
      // Absent, not undefined: reporting steps are counted.
      ...(providerCostUsd === undefined ? {} : { providerCostUsd }),
      ...(servedBy === undefined ? {} : { servedBy }),
      generationMs: firstChunkAt ? Date.now() - firstChunkAt : 0,
      attempt,
    };
  }

  /** Run one tool call through the EXACT permission sequence (spec §2.1/§2.4):
   *  validate → doom-loop → guards → decide → (ask) → execute. Permission
   *  callbacks throw a tagged failure for the driver to finalize the group;
   *  ordinary tool failures are RESULTS the model can repair from, except a
   *  user cancel which returns the 'interrupted' sentinel, and a dismissed
   *  question which returns EndTurnResult — both let the loop unwind. */
  private async runOneTool(call: ToolCall, recentCalls: string[]): Promise<ToolResultPayload | 'interrupted' | EndTurnResult> {
    const tool = this.toolByName.get(call.toolName);
    if (!tool) return { text: `Unknown tool ${call.toolName}. Available: ${[...this.toolByName.keys()].join(', ')}.`, isError: true };

    // 1. Validate (zod) — invalid args are a RESULT the model repairs from, not
    //    a crash, and precede permissions (never ask about garbage).
    const parsed = parseToolArgs(tool, call.input);
    if (!parsed.success) {
      // Worded in arg-errors.ts (ledger D-2): names the unknown / missing /
      // mistyped parameter and, for an unknown one, the parameters that exist —
      // the strict schemas below make that the common case for CC-trained models.
      return { text: formatArgErrors(call.toolName, parsed.error, tool.inputSchema), isError: true };
    }
    const args = parsed.data;

    // G-1: per-turn BashOutput cap (D7) — checked AFTER validation so a
    // malformed call never spends a read, and BEFORE the doom loop, which it
    // replaces for this tool.
    if (call.toolName === 'BashOutput') {
      this.bashOutputReadsThisTurn += 1;
      if (this.bashOutputReadsThisTurn > BASH_OUTPUT_READS_PER_TURN) {
        return { text: `You have read background output ${BASH_OUTPUT_READS_PER_TURN} times this turn. Do NOT use this tool again without instruction from the user. Do NOT attempt to continuously poll for outputs — the finished notice arrives automatically.`, isError: true };
      }
    }

    // 2. Doom loop (BEFORE permissions — a stuck model shouldn't spam asks).
    //    `args` is parsed.data (zod-NORMALIZED), so the signature is canonical:
    //    two calls that differ only in JSON key order still count as identical.
    const sig = `${call.toolName}:${JSON.stringify(args)}`;
    // Window length = the profile's doom-loop threshold: small local
    // models (threshold 2) trip sooner than cloud models (default 3). Trip when
    // the last `threshold` calls are all identical; an allow resets the window.
    // G-1: BashOutput never enters the window — see DOOM_LOOP_EXEMPT_TOOLS.
    const threshold = this.profile.doomLoopThreshold;
    if (!DOOM_LOOP_EXEMPT_TOOLS.has(call.toolName)) {
      // WHY (recovery piece): the first repeat is answered with a steering note INSIDE the result and the turn goes on;
      // the old person question is only the backstop for a model that ignores the notes (tool-loop-guard.ts).
      const verdict = judgeToolCall(recentCalls, sig, threshold);
      if (verdict.kind === 'steer') return { text: verdict.text, isError: true };
      if (verdict.kind === 'ask') {
        const d = this.opts.askUser ? await permissionCallback(() => this.opts.askUser!({ sessionId: this.opts.sessionId, toolName: 'doom_loop', toolInput: { repeated: call.toolName }, denyListed: false })) : undefined;
        if (d?.behavior === 'canceled') return 'interrupted';
        if (d?.behavior !== 'allow') return { text: `Stopped: you have kept repeating the same calls even after being told. Try a different approach, or answer the user.`, isError: true };
        recentCalls.length = 0;   // allow resets the window
      }
    }

    // 2.5 Interactive tools (AskUserQuestion): the ask IS the execution. Skip
    //     guards/decide — there is no side effect to gate; the ask rail supplies
    //     pause/cancel semantics. The card's answers come back via updatedInput
    //     (broker passthrough), formatted here into the tool result. Kept BELOW
    //     the doom-loop check on purpose: a model re-asking the identical question
    //     three times IS a doom loop and should still trip.
    if (tool.interactive) {
      if (!this.opts.askUser) return { text: `No user-interaction handler is wired for this session; ${call.toolName} cannot run. This is a configuration error.`, isError: true };
      const d = await permissionCallback(() => this.opts.askUser!({ sessionId: this.opts.sessionId, toolName: call.toolName, toolInput: call.input as any, denyListed: false }));
      if (d.behavior === 'canceled') return 'interrupted';
      // A HUMAN dismissal ENDS THE TURN: closing the card is the user taking the
      // turn back, not permission to guess. Still a real tool result so
      // call/result pairing holds — the loop stops right after recording it.
      // `dismissed` is stamped only by PermissionBroker.respond (see its WHY):
      // the OTHER askUser implementations are policies with no human behind
      // them, and for them a deny means "you may not ask, carry on and finish".
      if (d.behavior === 'deny' && d.dismissed) return { kind: 'end-turn', payload: { text: DISMISSED_TOOL_TEXT, isError: true } };
      if (d.behavior !== 'allow') return { text: REFUSED_ASK_TEXT, isError: true };
      return { text: formatAnswers(args as any, d.updatedInput) };
    }

    // 3. Tool-layer guards (below ALL configuration) — PATH-subject tools only.
    //    See NON_PATH_SUBJECT_TOOLS: Bash's subject is a command string and
    //    Skill's is a skill id; TodoWrite's is undefined and skipped by the
    //    `subject !== undefined` test.
    const subject = tool.permissionSubject(args);
    let externalAsk = false;
    if (subject !== undefined && !NON_PATH_SUBJECT_TOOLS.has(call.toolName)) {
      const verdict = checkPathGuard(subject, this.opts.cwd, this.opts.internalReadRoots);
      if (verdict.kind === 'deny') return { text: verdict.reason, isError: true };
      if (verdict.kind === 'external') {
        // Before raising the ask: did the model INVENT this outside path for a
        // file that actually lives in the workspace? (2026-08-16 stuck-session
        // investigation — a local model turned Glob's workspace-relative
        // "ROADMAP.md" into "/youcoded-dev/ROADMAP.md" and the turn hung on an
        // approval prompt for a location that exists nowhere.) Answering with
        // the real path is both more useful and less alarming than asking the
        // user to authorize fiction. Only fires for tools whose target must
        // pre-exist, only when the outside path is confirmed absent, and only
        // when the replacement is confirmed present INSIDE the cwd jail — so
        // it can never widen what the model may reach.
        const match = REQUIRES_EXISTING_TARGET.has(call.toolName)
          ? workspaceMatchFor(subject, this.opts.cwd, isExistingFile)
          : null;
        if (match !== null) {
          return {
            text: `${call.toolName} rejected: nothing exists at ${subject}, and that path is outside the workspace. `
              + `The file is at ${match} inside the workspace — retry with that path.`,
            isError: true,
          };
        }
        // A read tool looking outside the workspace no longer forces a card —
        // see READ_ONLY_PATH_TOOLS for why this is not a hole. Falling THROUGH
        // (rather than returning 'ok' early) is deliberate: decide() still runs
        // below, so an explicit deny/ask rule the user set for Read still wins,
        // and — because the ask is no longer synthetic — an "Always allow" on
        // one of those rule-driven asks is now a promise the engine can keep.
        if (!READ_ONLY_PATH_TOOLS.has(call.toolName)) {
          // WHY: this grant removes only the outside-folder toll. The normal
          // permission decision still runs, and credential denies ran above.
          externalAsk = !(this.externalEditsAllowed && !this.opts.isSpecialistChild
            && (call.toolName === 'Write' || call.toolName === 'Edit'));
        }
      }
    }

    // 3a. Card #207: a comment tool pointed at a file in another folder. Before
    //     this, ReadFileComments had no path subject at all and the store
    //     refused the call outright ("path-outside-project"), so the person
    //     was never asked. Now it asks — once, or for the rest of this chat —
    //     and the tool keeps that file's comments by its real location.
    const commentsReach = outsideCommentsVerdict(call.toolName, args, this.opts.cwd);
    if (commentsReach.kind === 'deny') return { text: commentsReach.reason, isError: true };
    if (commentsReach.kind === 'outside') {
      externalAsk = !(this.outsideCommentsAllowed && !this.opts.isSpecialistChild);
    }

    // 3b. Admin commands ask unless explicitly approved; refused elevation tools
    // stay refused. WHY: an admin grant waives only the sudo toll, so removing
    // protected folders or naming secret files still triggers its own floor.
    // These are friction, not a sandbox; the parsers read visible shell syntax.
    const bashCtx = { cwd: this.opts.cwd, shellCwd: this.shellCwd ?? undefined, home: os.homedir() };
    const isBash = call.toolName === 'Bash' && typeof subject === 'string';
    const judged = isBash ? judgeCommand(subject, bashCtx) : null;
    const adminVerdict = judged?.admin;
    if (adminVerdict?.kind === 'refuse') {
      // Denied below every rule, same as a deny-list hit — never logs the
      // command, only which of the four words tripped it.
      log('INFO', 'HarnessSession', 'the admin floor refused a command outright', { sessionId: this.opts.sessionId, word: adminVerdict.word });
      // Per-word message (review T1-4): pkexec/run0 vs doas/su fail for
      // DIFFERENT reasons — refuseMessage states the true one for each word.
      return { text: refuseMessage(adminVerdict.word), isError: true };
    }
    const isAdmin = adminVerdict?.kind === 'admin';
    // 4. Re-read configured rules (including mode-scoped admin consent) on every call.
    const decidedBase: PermissionDecision = externalAsk
      ? { action: 'ask', denyListed: false }
      : await permissionCallback(() => this.opts.decide?.(call.toolName, subject, { shellCwd: this.shellCwd ?? undefined, envChanged: this.shellEnv !== null && Object.keys(this.shellEnv).length > 0, work: judged?.work }) ?? Promise.resolve<PermissionDecision>({ action: 'ask', denyListed: false }));
    // Ask first, websites: a site already approved in this chat (here, or by the parent
    // chat for a helper) turns the first-visit ask into an allow. Only an ASK is
    // softened: a deny rule the person set for the site still denies.
    const siteApproved = call.toolName === 'WebFetch' && typeof subject === 'string'
      && (this.approvedSites.has(subject) || (this.opts.parentApprovedSites?.().has(subject) ?? false));
    const configuredBase: PermissionDecision = siteApproved && decidedBase.action === 'ask' && !decidedBase.denyListed
      ? { action: 'allow', denyListed: false } : decidedBase;
    let skipUpfrontAdminPassword = isAdmin && (this.adminCommandsAllowed || configuredBase.passwordlessAdminAllowed === true);
    const configured = isAdmin ? applyAdminApproval(configuredBase, subject!, skipUpfrontAdminPassword, judged?.work) : configuredBase;
    const floorStop: FloorStop | undefined = isAdmin && !skipUpfrontAdminPassword ? 'admin' : (judged ? judged.floor : protectedConfigStop(call.toolName, subject, this.opts.cwd, false)); // saved permissions/hooks always ask (tools/protected-config.ts)
    if (floorStop) log('INFO', 'HarnessSession', 'a floor below the permission rules forced an ask', { sessionId: this.opts.sessionId, floor: floorStop });
    // denyListed: true so Full auto shows its stop band (worded per floorStop —
    // deny-list-copy.ts) like any deny-list stop, instead of silently running.
    const decision: PermissionDecision = floorStop && configured.action !== 'deny'
      ? { action: 'ask', denyListed: true }
      : configured;
    // A forced ask never consults stored rules, so "Always allow" could never
    // be honoured for it — the card hides the button and nothing is remembered.
    const forcedAsk = externalAsk || floorStop !== undefined;
    // A deny may carry its own model-facing reason (PermissionDecision.message):
    // the specialist caps (child-permissions.ts) refuse with "not available to
    // this specialist" / "read-only charter", which tells the model what to do
    // instead. Without the reason a refused child reads the generic copy and
    // retries the identical call until its step budget is gone. The generic
    // sentence stays the default for every decide() that supplies no message.
    if (decision.action === 'deny') return { text: decision.message ?? `The ${call.toolName} call was blocked by a permission rule.`, isError: true };
    // Q-2: the person already said "for this conversation" to file edits. Only an ordinary ask is softened: a deny, a
    // deny-list stop and every forced ask (outside the project, secrets floor, saved-permissions floor) still happen.
    const editsPreApproved = decision.action === 'ask' && !decision.denyListed && !forcedAsk && this.editsAllowedForChat
      && !this.opts.isSpecialistChild && (call.toolName === 'Write' || call.toolName === 'Edit');
    // Set below when the person's Always allow saves a one-website download rule (see 4b).
    let ask_savedDownloadHost: string | undefined;
    if (decision.action === 'ask' && !editsPreApproved) {
      // An ABSENT handler is a WIRING gap, not a user cancel — surface it as a
      // decline RESULT (the model can't proceed) instead of the 'interrupted'
      // sentinel, so a misconfiguration never masquerades as an ESC/interrupt.
      if (!this.opts.askUser) return { text: `No approval handler is wired for this session; the ${call.toolName} call cannot be approved. This is a configuration error.`, isError: true };
      // `external` tells the renderer this ask was forced by the path guard, so
      // ToolCard hides "Always allow" (see the guarded emit below for why).
      // `subject` is the SAME value the remember-rule emit below uses
      // as `pattern` — threaded through so a routed CHILD ask (child-ask-
      // router.ts, which has no other way to reach it) can persist the exact
      // same rule a root session's own remember-rule listener would.
      const d = await permissionCallback(() => this.opts.askUser!({ sessionId: this.opts.sessionId, toolName: call.toolName, toolInput: call.input as any, denyListed: decision.denyListed, external: externalAsk, ...(floorStop ? { floorStop } : {}), subject }));
      if (d.behavior === 'canceled') return 'interrupted';
      // Task 8: d.message carries specific copy for a deny that ISN'T a real
      // user decline — e.g. child-ask-router's outside-the-folder refusal for
      // a specialist, which must not read as "the user said no" when no user
      // was ever asked. Falls back to the real-decline copy
      // (still accurate for an actual respond({behavior:'deny'})).
      if (d.behavior !== 'allow') return { text: d.message ?? 'The user declined this action. Ask what they would like instead, or try a different approach.', isError: true };
      // Yes on a website's first-visit card covers that site for the rest of this chat.
      if (call.toolName === 'WebFetch' && typeof subject === 'string') this.approvedSites.add(subject);
      // WHY: only the specific outside-file ask can authorize this memory-only
      // exception. Child sessions never inherit it, even when sharing a parent.
      if (externalAsk && !this.opts.isSpecialistChild && d.allowExternalEditsForSession === true
        && (call.toolName === 'Write' || call.toolName === 'Edit')) this.externalEditsAllowed = true;
      if (d.allowEditsForChat === true && !externalAsk && !floorStop && !this.opts.isSpecialistChild
        && (call.toolName === 'Write' || call.toolName === 'Edit')) this.editsAllowedForChat = true;
      // Card #207: the comment-tool counterpart — main assistant only.
      if (externalAsk && commentsReach.kind === 'outside' && !this.opts.isSpecialistChild
        && d.allowOutsideCommentsForSession === true) this.outsideCommentsAllowed = true;
      // WHY: a later destructive-command ask can carry a valid admin choice
      // without the admin floor marker. Honor it, but never a protected-path floor.
      if (isAdmin && (!floorStop || floorStop === 'admin') && d.adminApprovalScope) {
        skipUpfrontAdminPassword = true; // real password needs still go through verified askpass
        if (d.adminApprovalScope === 'session') this.adminCommandsAllowed = true;
        const rule = adminRuleFor(d.adminApprovalScope, subject!);
        if (rule) this.emit('remember-rule', rule);
      }
      // Ordinary Always allow persists only when no external/path floor forced the ask.
      // Admin consent above reuses exact Bash rules; its Full Auto scope is a distinct subject.
      if (d.always && !forcedAsk && !d.adminApprovalScope) {
        // The card sent a width, not a pattern — rememberedRuleFor derives the
        // rule here, in main. null means this command may not be remembered at
        // any width, so nothing is emitted.
        for (const rule of rememberedRulesFor(call.toolName, subject, d.grantScope, this.opts.cwd, { chains: getShell().label !== 'PowerShell' })) {
          this.emit('remember-rule', rule);
          // WHY: they chose "this website only", so this first run is guarded too. (guardDownload re-checks the command's own website.)
          if (rule.match === 'download-host') ask_savedDownloadHost = rule.pattern?.split(' ')[1];
        }
      }
    }

    // WHY: approved passwordless commands must not ask for a password speculatively.
    // The same adminPasswordService/env still reaches Bash below: sudo's REAL
    // password request is verified and shown by askpass if one is actually needed.
    // A one-time Run it keeps the existing up-front password flow.
    if (isAdmin && isBash && !skipUpfrontAdminPassword && this.opts.adminPasswordService) {
      const expectedArgvLines = visibleSudoLines(subject);
      if (expectedArgvLines.length > 0) {
        const upFront = await this.opts.adminPasswordService.askUpFront({
          sessionId: this.opts.sessionId,
          toolCallId: call.toolCallId,
          expectedArgvLines,
        });
        if (upFront === 'canceled') return 'interrupted';
      }
    }

    // 4b. Same-website guard (review deck round 3, Q-7): only a link-following download allowed by a saved one-website rule
    //     (or just saved with Always allow) is walked and rewritten; a plain Yes, exact grant or mode runs as typed.
    let execArgs = args;
    const guardHost = decision.action === 'allow' ? decision.downloadGuard?.host : ask_savedDownloadHost;
    if (guardHost !== undefined && isBash && typeof subject === 'string') {
      const g = await guardDownload(subject, guardHost, { signal: this.abort!.signal });
      if (g.kind === 'stopped') return { text: g.message, isError: true };
      execArgs = { ...(args as object), command: g.command } as typeof args;
    }

    // 5. Execute (defineTool owns truncation + the actionable-error catch).
    this.toolCallCount += 1;
    return tool.execute(execArgs, {
      sessionId: this.opts.sessionId,
      cwd: this.opts.cwd,
      signal: this.abort!.signal,
      // Task 6/7: the Task tool's own call id, threaded through as
      // createChild's future parentToolCallId so the host can stamp the
      // child's display events with the launch card they belong under.
      toolCallId: call.toolCallId,
      // This session's CURRENT binding identifies the provider for automatic
      // specialist defaults and serves an explicit `model: "parent"` request.
      // Reads this.binding, not opts.binding, so a mid-session swap is reflected on the
      // very next tool call, same as every other live-state field here.
      binding: this.binding,
      readRegistry: this.readRegistry,
      servedReads: this.servedReads,      // G-11 re-read dedupe (see the field's WHY)
      servedSkills: this.servedSkills,    // Skill repeat guard (see the field's WHY)
      toolCallIndex: this.toolCallCount,
      shellCwd: this.shellCwd ?? this.opts.cwd,
      setShellCwd: (next: string) => {
        this.shellCwd = next;
      },
      shellEnv: this.shellEnv ?? {},
      setShellEnv: (next: Record<string, string>) => {
        this.shellEnv = next;
      },
      // G-1: the session's shell registry (host-owned — see
      // NativeSessionHost.shellsFor). Spread so an unwired session leaves
      // ctx.shells genuinely absent rather than explicitly undefined.
      ...(this.opts.shells ? { shells: this.opts.shells } : {}),
      // admin-password design §2.3/§6/§11 task 5: same spread convention —
      // absent means Bash never registers/never gets the askpass env,
      // exactly the pre-feature behavior.
      ...(this.opts.runningCalls ? { runningCalls: this.opts.runningCalls } : {}),
      ...(this.opts.adminPasswordEnv ? { adminPasswordEnv: this.opts.adminPasswordEnv } : {}),
      ...(this.opts.adminPasswordService ? { adminPasswordService: this.opts.adminPasswordService } : {}),
      todos: this.todos,
      supportsVision: this.profile.supportsVision,
      // WHY: Read prepares an over-limit picture against the SAME limits the
      // driver gates with, so its derivative is never refused downstream.
      imageLimits: this.imageLimits,
      ...(this.opts.toolServices ? { services: this.opts.toolServices } : {}),
    });
  }

  /** Backoff for temporary provider failures; exhaustion rethrows. */
  private async withRetry<T>(fn: (registerRetraction: (retract: () => void) => void) => Promise<T>): Promise<T> {
    // After a costly failed attempt, only one more.
    let lastChance = false;
    for (let attempt = 0; ; attempt++) {
      let retractAttempt: (() => void) | undefined;
      this.attemptSpend = null;   // a throw before the stream starts must not read the previous attempt's spend
      try {
        return await fn((retract) => { retractAttempt = retract; });
      } catch (err: any) {
        // A failed attempt that streamed was billed: estimate it.
        const spend = this.attemptSpend as (() => { inputTokens: number; outputTokens: number } | null) | null;   // (cast: TS narrows the field to null from the reset above)
        const spent = spend?.() ?? null; this.attemptSpend = null;
        if (spent) { this.failedAttemptUsage.inputTokens += spent.inputTokens; this.failedAttemptUsage.outputTokens += spent.outputTokens; }
        // A refused thinking level: learn the accepted ones and re-run once.
        if (!this.abort?.signal.aborted && this.reasoningPolicy.noteRejection(err)) { retractAttempt?.(); continue; }
        const waitMs = this.abort?.signal.aborted ? null : retryWaitMs(err, attempt, this.retryDelays);
        if (waitMs === null) throw err;
        if (lastChance) throw err;
        if (spent && !this.opts.free && attemptWasCostly(costForUsage({ ...spent, cacheReadTokens: 0, cacheCreationTokens: 0 }, this.opts.pricing))) lastChance = true;
        // On a first network failure, ask whether the computer is offline before the retry ladder (not for local
        // servers).
        if (attempt === 0 && classifyFailure(err).code === 'network' && !failedAgainstLocalServer(err, this.profile.providerType)
          && !(await (this.opts.checkInternet ?? realCheckInternet)().catch(() => true))) {
          throw new NoInternetError(err);
        }
        // Erase the failed attempt first.
        retractAttempt?.();
        if (!this.opts.isSpecialistChild && waitMs >= 1000) this.emitEvent('assistant-thinking', { stallWarning: { retryInMs: waitMs, willRetry: true, reason: classifyFailure(err).code } });
        await abortableDelay(waitMs, this.abort?.signal);
        if (this.abort?.signal.aborted) throw err;
      }
    }
  }

  interrupt(): void {
    this.interrupted = true;
    this.abort?.abort();
  }

  /** Manual Retry of the parked step; completed calls stay. False if it already moved on (the race guard). */
  retryStalledStep(): boolean {
    const resolve = this.resolveRetry;
    if (!resolve) return false;
    this.resolveRetry = null;
    resolve();
    return true;
  }

  /** Queues a correction for the next step boundary. False when no turn is running: the caller records it as missed. */
  postSteer(text: string): boolean {
    const inFlight = this.abort !== null;
    if (inFlight) this.pendingSteers.push(text);
    return inFlight;
  }

  /** Steers posted during the final step, so they can be reported as not applied. */
  drainUnappliedSteers(): string[] {
    return this.pendingSteers.splice(0);
  }

  destroy(): void { this._currentUsageProgress = null; this.abort?.abort(); this.warmup.cancel(); this.removeAllListeners(); }
}
