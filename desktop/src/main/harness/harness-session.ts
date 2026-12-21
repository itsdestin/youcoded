// HarnessSession — the native runtime's multi-step agentic turn driver
// (spec §2.3/§2.4). Phase 2 replaced v0's single streamText call with a
// step LOOP: each step is one streamText consumption; tool-calls are validated,
// permission-gated, and executed in the model's order (back-to-back read-only
// lookups are started together — CONCURRENT_SAFE_TOOLS); results feed the next step until the
// model stops (no tool calls) or a budget/interrupt ends the turn.
//
// The v0 outer shell survives verbatim: the re-entrancy guard, the abort-race
// stream iterator (providers can ignore abort signals — racing guarantees
// interrupt() always ends the turn), the delta partId semantics, and the
// catch → user-interrupt vs session-error split. The transcript-event emit
// surface is FROZEN — this driver emits ONLY the pre-existing TranscriptEventType
// values; max_steps and doom_loop surface as PERMISSION ASKS (askUser), never as
// new event types.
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
// WHY (launch speed, 2026-12-01): the `ai` package (~80 ms on a PC, more on the phone) used to load
// at every app start through this file. It now loads the first time a chat turn needs it and is
// kept. A plain require() (not import()) because the call sites below include synchronous ones.
type AiSdk = typeof import('ai');
let aiSdk: AiSdk | undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
const ai = (): AiSdk => (aiSdk ??= require('ai') as AiSdk);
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
import { syncBrowserTools } from './tools/browser';
import { syncMediaTools } from './tools/media';
import { destructiveRmVerdict } from './tools/rm-target';
import { secretPathVerdict } from './tools/bash-secret-paths';
import { protectedConfigStop } from './tools/protected-config-bash';
import { adminCommandVerdict, refuseMessage, visibleSudoLines } from './tools/admin-command';
import * as os from 'os';
import { readImageFromDisk, MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES_PER_TURN, MAX_ATTACHMENT_BYTES, imageNote, withEdgeCap } from './image-support';
import { collapseOversizedImageParts, collapseLargestImageParts, fitHistoryToImageLimits, fitHistoryToImageLimitsSync, userAttachmentParts } from './image-history';

// Tools whose permission SUBJECT is not a filesystem path. Bash's is a command
// string; Skill's is a skill id. Both would be canonicalized against cwd and run
// through the credential denylist by checkPathGuard, and matched against rule
// globs by injectPathTriggers — neither is meaningful for a non-path.
//
// This used to be spelled inline as `toolName !== 'Bash'`, which silently gave
// Skill the wrong treatment the moment it was added (found in the 2026-07-28
// branch review). Naming the set means the next non-path-subject tool has one
// place to declare itself instead of inheriting file-tool behavior by default.
//
// Fix 4 (review round 1): Task's subject is a CHARTER-SCOPED CONSENT KEY
// (`${charter}:${work_dir}`, tools/task.ts's permissionSubject), not a bare
// path — the charter prefix exists precisely so a remembered "Always allow"
// for a read-only specialist can't silently cover a future read-write one at
// the same path (spec §5: the charter is the unit of envelope consent).
// Running that string through checkPathGuard/injectPathTriggers would try to
// canonicalize "read-only:/home/x/proj" AS a path, which is a category error
// exactly like Bash's command string or Skill's id above — workDir containment
// itself is already enforced inside NativeSessionHost.createChild.
const NON_PATH_SUBJECT_TOOLS = new Set(['Bash', 'Skill', 'Task',
  // WebSearch's subject is a search QUERY and WebFetch's is a URL. Neither is a
  // path, so canonicalizing them against the cwd is the same category error as
  // Bash's command string above — and it had a real bite: a URL is resolved to
  // `<cwd>/https:/host/path`, so fetching a page whose last segment looks like a
  // credential file (`/.env.example`, `/id_rsa.pub`) tripped the SECRET hard-deny
  // and the fetch was refused as "it looks like a credential or secret file".
  // Nothing about a web request is gated by the filesystem jail. (2026-08-18 spec.)
  'WebSearch', 'WebFetch']);

/** Tools that only LOOK at the filesystem. An outside-the-workspace path no
 *  longer forces an approval card for these — in ANY permission mode, Ask First
 *  included (Destin, 2026-09-05: "permissions boundaries should only really be
 *  for actions that change things").
 *
 *  WHY this is not a hole. Three reasons, in order of weight:
 *   1. Bash is exempt from this guard entirely (NON_PATH_SUBJECT_TOOLS above),
 *      so the model could already `cat` any of these bytes with no card. The
 *      prompt was charging the polite tools a toll the terminal walks past.
 *   2. Credential and secret paths are hard-DENIED inside checkPathGuard, above
 *      this point, and that deny is unchanged and still cannot be overridden.
 *   3. Reading changes nothing. Write and Edit are deliberately absent from this
 *      set and still raise the outside-the-workspace card exactly as before.
 *
 *  Every other harness draws the line in the same place: Codex and Hermes fence
 *  writes and leave reads open, Pi gates neither. */
const READ_ONLY_PATH_TOOLS = new Set(['Read', 'Grep', 'Glob']);
/** Tools that may run AT THE SAME TIME when a model asks for several in one step.
 *  WHY (2026-12-07, harness review): the doctrine has told cloud models to batch
 *  independent reads and searches since 2026-09, but the loop still ran them one
 *  after another, so a batched step cost the sum of its calls instead of the
 *  slowest one. Only calls that change nothing AND never raise a card at the
 *  baseline (permission-types.ts `rulesForMode`: "reads + web free in every mode")
 *  are here, so running them together cannot reorder side effects and, at the
 *  baseline, raises no card. (A person's own "ask" rule on one of these tools can
 *  still show several cards at once; each is answered independently.) WebFetch is left out: in Ask first it asks once per website,
 *  and two fetches of one new site would show two cards. Write/Edit/Bash and
 *  everything else stay strictly in order. Results are still processed, capped
 *  and recorded in the model's order (see the tool loop), so history is unchanged. */
const CONCURRENT_SAFE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'WebSearch']);
/** At most this many lookups start together; the next call starts a fresh run when the loop
 *  reaches it. WHY: a step of 30 Greps would otherwise launch 30 ripgrep processes at once. */
const MAX_CONCURRENT_LOOKUPS = 8;
/** Key-order-independent JSON, so two calls that differ only in key order count as one repeat.
 *  (The AI SDK already hands over schema-ordered input today; this keeps that from mattering.) */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
/** G-1: a poll is SUPPOSED to repeat, so BashOutput is exempt from the
 *  doom-loop signature window; BASH_OUTPUT_READS_PER_TURN is the
 *  guard instead. */
const DOOM_LOOP_EXEMPT_TOOLS = new Set(['BashOutput']);
/** D7: flat cap on BashOutput calls per turn, regardless of result — a chatty
 *  build returns new output on every poll, which no empty-result counter catches. */
export const BASH_OUTPUT_READS_PER_TURN = 8;

// Tools whose target MUST already exist for the call to mean anything. Only
// these can have an external_directory ask short-circuited by
// workspaceMatchFor (2026-08-16): for them "nothing is there" is definitively
// a mistake, so recovering the workspace file the model meant is strictly
// better than an approval prompt about a fictional location.
//
// Write is deliberately ABSENT. "Doesn't exist yet" is its NORMAL case —
// creating a new file outside the workspace is a real request a user may well
// want to approve, and diverting it would refuse an action nobody rejected.
// Glob/Grep are absent too: their subject is a DIRECTORY to search, and this
// helper answers a file-shaped question.
const REQUIRES_EXISTING_TARGET = new Set(['Read', 'Edit']);

/** The disk question REQUIRES_EXISTING_TARGET tools are asking. Never throws —
 *  a permission error reading someone else's directory answers "not a file I
 *  can offer you", which is exactly the right answer here. */
function isExistingFile(absPath: string): boolean {
  try { return fs.statSync(absPath).isFile(); } catch { return false; }
}

/** The rule an "Always allow" persists.
 *
 *  The RENDERER never supplies a pattern — only a width selector — and this
 *  re-derives from the tool call the session already holds. A renderer that could
 *  name its own pattern could grant itself anything, because remembered rules are
 *  the final precedence layer, above the destructive deny-list.
 *
 *  Returns null when nothing may be remembered for this call.
 *
 *  Exported (Fix, Important 6, final review): this is the ONE function that
 *  decides both the confirm-sentence width (indirectly, via the caller
 *  reading `scope`) and the stored rule's pattern/match shape — a routed
 *  specialist ask (child-ask-router.ts) used to hand-build its own
 *  `{tool, pattern: subject, action:'allow', specialist}` object instead of
 *  calling this, which silently dropped every "never rememberable" case this
 *  function enforces (e.g. a bare `git push`, whose bashGrantOptions is empty
 *  — see below) and discarded the grant WIDTH the user actually picked,
 *  always storing an exact-match rule regardless of `grantScope`. It now
 *  goes through here, merging in `specialist` itself (this
 *  function has no concept of a specialist key — it's the same builder a
 *  root session's own ask uses). */
export function rememberedRulesFor(
  toolName: string,
  subject: string | undefined,
  scope: GrantScope | undefined,
  cwd?: string,
  opts: { chains?: boolean } = {},
): PermissionRule[] {
  if (toolName === 'Bash' && typeof subject === 'string') {
    // The subject is passed through untouched — bashGrantOptions does not trim,
    // so the exact rung is byte-identical to what the engine compares later.
    const options = bashGrantOptions(subject, opts);
    // Empty means no grant of any width may be offered (a bare `git push`, whose
    // target is not in the command and changes underneath the grant). Fail closed.
    if (options.length === 0) return [];
    // Fall back to the NARROWEST option when the requested width was not offered
    // for this command — never widen past what bashGrantOptions produced.
    const picked = options.find((o) => o.scope === (scope ?? 'exact')) ?? options[0];
    // Q-1: a joined-up command's "each part on its own" choice stores one rule per part.
    return picked.rules ?? [picked.rule];
  }
  // Q-3: "files in this folder" on an edit stores a folder rule for Edit AND Write (so a NEW file in the folder is
  // covered too). WHY the exact fallback: if the folder cannot be derived (a path outside the project, a `..`), the
  // narrowest grant is the only honest one. Secret files and outside files never get this far: the card hides Always allow.
  if (scope === 'folder' && isFileEditTool(toolName) && typeof subject === 'string') {
    const folderRules = folderRulesFor(subject, cwd);
    if (folderRules) return folderRules;
  }
  // Fix (Critical 1, final review): Task's subject is undefined ONLY for a
  // task_id management call (steer/resume/interrupt), which never carries a
  // charter/work_dir — every OTHER Task call has a real `${charter}:${workDir}`
  // subject (tools/task.ts's permissionSubject). Falling through to the
  // tool-wide branch below (built for genuinely subject-less tools like
  // TodoWrite) would let a single "Always allow" on a task_id call persist a
  // pattern-less `{tool:'Task', action:'allow'}` rule that then silently
  // pre-approves EVERY future Task call — including a brand-new read-write
  // spawn at any directory, which the user never saw or consented to. Fail
  // closed: no rule of ANY width is ever remembered for a subject-less Task
  // call — mirrors the existing "no grant possible" precedent (Bash commands
  // with no safe width, e.g. bare `git push`, above return null the same way).
  // The ask itself still resolves 'allow' for this one call either way.
  if (toolName === 'Task' && subject === undefined) return [];
  if (subject === undefined) return [{ tool: toolName, action: 'allow' }];
  // Non-Bash subjects are literal paths / ids. match:'exact' makes them mean what
  // the confirm always claimed — a path containing '*' was a wildcard grant.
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
import { planCompaction, pruneToolOutputs, summarizePrompt, estimateTokens, countImageOutputs, contextBudget, planContextBudget, selectCompactionCut, isJunkSummary, summaryOrStandIn, summaryProvenanceNote, markAppGenerated, fitSummaryToolOutputs, validateCompactionCandidate, hasSummaryHeadings, withoutReasoning, SUMMARY_NUDGE, type CompactionConfig } from './compaction';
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
  costForUsage, costForSteps, preferredCostUsd, providerCostFromMetadata, servedByFromMetadata, costDisagreement,
  COST_DISAGREEMENT_THRESHOLD, addComparableTurn, sessionCostDisagreement, modelCostDisagreements,
  NO_SESSION_COST_TOTALS, COST_GAP_RELOG_FACTOR,
  type ModelPricing, type SessionCostTotals,
} from './pricing';
import { log } from '../logger';
// Limits and honest-numbers pieces (plan 2026-12-18 §2/§4/§5). Logic lives in these modules; this file only calls them.
import { capRetryFor } from './output-cap-retry';
import { contextUsedAfterStep, carriesReasoning } from './context-meter';
import { silentOverflowKind } from '../providers/overflow-patterns';
import { SilentContextOverflow } from '../providers/context-overflow';

export interface HarnessSessionOpts {
  sessionId: string; cwd: string; harness: HarnessManifest; binding: ModelBinding;
  /** Host admission backstop; must run before accepting any model/history mutation. */
  assertReady?: () => void;
  /** Model context window (from the catalog); null = unknown — the budget math then uses
   *  profile.assumedContextWindow (250k cloud, 32k on this computer), never stored here. */
  contextLength?: number | null;
  /** Host-only durable commit. Its resolved event has already been appended;
   *  a rejection must leave this history unchanged and emit no summary marker. */
  commitCompaction?: (proposal: {
    event: EventOf<'compact-summary'>; resumeFromEventUuid: string; coveredThroughEventUuid: string;
    sourceRevision: number; eventUuids: string[];
  }) => Promise<EventOf<'compact-summary'>>;
  /** Resolved price for the bound model, or null when none is published.
   *  Re-resolved on setBinding, so a mid-session model swap prices only the
   *  turns that run AFTER it — a turn is never repriced retroactively. */
  pricing?: ModelPricing | null;
  /** The bound model costs nothing to run (local engine, or a published rate
   *  card of all zeroes). Resolved by the host alongside `pricing`, because
   *  only the host knows the provider type. */
  free?: boolean;
  // --- Plan A additions — all injected by NativeSessionHost: ---
  /** The tool set this session may call. Absent/[] = v0 chat behavior (the
   *  Chat-preset path: plain text, no tool plumbing invoked). */
  tools?: NativeTool[];
  /** Root-only synchronous FIFO claim. restore returns an unaccepted claim to the host
   * if an event append fails; no second turn or await occurs during a claim. */
  takeReadyBusyMessage?: () => ({ id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; restore?: () => void } | undefined);
  /** Pure permission decision for (tool, subject) — the configured layers
   *  (preset/mode/deny-list/remembered). Absent → every gated tool asks. */
  decide?: (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean }) => Promise<PermissionDecision>;
  /** Raise an interactive permission ask (broker.ask bound to this session).
   *  Also the surface for the max_steps / doom_loop budget asks. */
  askUser?: (req: AskRequest) => Promise<AskDecision>;
  /** Thinking level per chat (src/main/harness/reasoning/): the catalog's facts for the bound model and
   *  the chat's saved choice. Absent = nothing about thinking is ever sent (today's behaviour). */
  reasoning?: SessionReasoningWiring;
  /** System prompt assembled ONCE at init; falls back to the
   *  harness's own systemPrompt for the Chat preset. */
  systemPrompt?: string;
  /** The labelled pieces `systemPrompt` was joined from, for the "What the
   *  assistant was given" panel. Carried rather than re-derived because
   *  re-assembling would shell out to git again and could report a different
   *  date or branch than the prompt the model actually received. Absent for a
   *  caller that assembled its own prompt (specialist children, tests). */
  promptParts?: Array<{ id: string; label: string; text: string }>;
  /** Runtime services threaded into every tool's ToolContext.
   *  Injected by NativeSessionHost (e.g. { search } → WebSearch). */
  toolServices?: ToolServices;
  /** Test hook: step-level retry backoff (ms). Defaults to [1000, 2000, 4000]. */
  retryDelays?: number[];
  /** Test hook (card #236): the app's own "is this computer online?" check, asked when a step fails
   *  with a network error. Defaults to the real one (network-check.ts). */
  checkInternet?: () => Promise<boolean>;
  /** Test hook: streaming inactivity watchdog timings (ms). Silence past
   *  `stallWarningMs` warns the user; a further `stallCountdownMs` of silence
   *  triggers the auto-retry / session-error. Default 60_000 / 15_000. */
  stallWarningMs?: number;
  stallCountdownMs?: number;
  /** Test hook: the TIME-TO-FIRST-TOKEN budget, which is separate from (and much
   *  larger than) `stallWarningMs` because prefill on a local model legitimately
   *  runs to minutes. Defaults to prefillBudgetMs(promptTokens). */
  prefillWarningMs?: number;
  /** Resolved capability profile: steers the doom-loop window and
   *  whether tools are attached at all. Absent → CLOUD_DEFAULT (full posture). */
  profile?: CapabilityProfile;
  /** Installed-skill source for the Skill tool (M3 item 1). Injected so tests can
   *  supply a fake instead of scanning the real ~/.claude — and so a machine with
   *  no skills is an expressible state rather than an environment accident.
   *  Absent → the real filesystem catalog. */
  skillCatalog?: SkillCatalog;
  /** Project rules + nested project instructions, indexed by path (M3 item 3).
   *  Absent → no path-triggered injection, which is exactly the pre-M3 behavior
   *  every existing caller and test relies on. */
  triggers?: TriggerIndex;
  /** The MCP servers this session may use, acquired by
   *  NativeSessionHost from the process-level McpManager at create/resume.
   *  Absent/[] → no MCP tools attached, exactly the pre-Task-6 behavior. */
  mcpServers?: ReadyServer[];
  /** Set ONLY by NativeSessionHost.createChild — true for a
   *  specialist child session. Belt-and-suspenders against depth-2
   *  delegation: createChild already never puts 'Task' in a child's filtered
   *  tool set (no SpecialistDefinition.allowedTools lists it), so this is a
   *  SECOND, independent gate on syncTaskTool, not the only one — a bug in
   *  either check alone still cannot let a specialist spawn its own
   *  specialists. Absent/false for every ordinary (non-child) session. */
  isSpecialistChild?: boolean;
  /** A helper reads the sites its parent chat already approved (Ask first). */
  parentApprovedSites?: () => ReadonlySet<string>;
  /** Task 10: directories checkPathGuard treats as internal to THIS
   *  session — readable without an external_directory ask, the same way
   *  Bash's own spillRoot() is (tools/guards.ts). Wired by NativeSessionHost
   *  (toolWiring) to exactly one root: this project's own
   *  sessions/<slug>/specialist-reports/ subdirectory (Important 5, final
   *  review — narrowed from the whole sessions/<slug>/ artifact directory,
   *  which also holds every OTHER conversation's transcript .jsonl and the
   *  delegation ledger sidecars; a model exempted from the ask for its own
   *  spill file must not get free read access to those too), where an
   *  oversized specialist report's spill file (NativeHome.writeSessionArtifact) lands —
   *  so the footer that tells the model "Read it if you need the rest"
   *  points at a path the guard will actually let it open. Absent → no
   *  exemption, which is the pre-Task-10 behavior every existing session (and
   *  every specialist CHILD, which never gets this wired) still gets. */
  internalReadRoots?: string[];
  /** Task 4 — this project folder's per-cwd specialist roster
   *  (SpecialistCatalog.roster(cwd)), wired by NativeSessionHost.toolWiring
   *  for a ROOT session only. syncTaskTool rebuilds the Task tool from THIS
   *  roster at the start of every turn — never once at construction — so a
   *  file dropped into a specialists folder shows up without a session
   *  restart. Absent → BUILTIN_ROSTER (createTaskTool's own default), which
   *  is exactly the pre-Task-4 behavior every existing test relies on. A
   *  specialist CHILD never gets this wired (its own syncTaskTool call is a
   *  no-op — isSpecialistChild withholds Task entirely), so its own roster
   *  identity never matters. */
  specialistRoster?: SpecialistRoster;
  /** G-1 background Bash: the HOST-owned registry for this session's
   *  background/handed-off commands (NativeSessionHost.shellsFor). Reaches the
   *  tools as ctx.shells; absent in tests, where Bash refuses a background
   *  start and a time limit still kills. */
  shells?: ShellRegistry;
  /** admin-password design §2.3/§11 task 5: this session's ONE RunningCalls
   *  registry, reaching tools as ctx.runningCalls. Absent in tests, same
   *  convention as `shells`. */
  runningCalls?: RunningCalls;
  /** admin-password design §2.3: `SUDO_ASKPASS`/socket/runtime vars, present
   *  only when the app's AskpassServer actually started. Reaches tools as
   *  ctx.adminPasswordEnv. */
  adminPasswordEnv?: Record<string, string>;
  /** admin-password design §2.4/R20/§6/§11 task 5: `askUpFront` is called
   *  HERE, in step 5 below, right after the approval card returns allow for
   *  a visibly-sudo Bash call — BEFORE tool.execute() spawns anything.
   *  `wipeUpfront` is also threaded into ctx.adminPasswordService so the
   *  tool layer (bash.ts/shell-registry.ts) can wipe an unconsumed hold on
   *  call exit. Absent when the app's AskpassServer never started (self-
   *  test failed, Windows, macOS off) — the up-front ask is then simply
   *  skipped and sudo fails as it did before this feature existed. */
  adminPasswordService?: Pick<AdminPasswordServiceLike, 'askUpFront' | 'wipeUpfront'> & Partial<Pick<AdminPasswordServiceLike, 'takeRefusal'>>;
}
// The opts second arg carries per-turn model construction hints. `serialToolCalls`
// (Task 10 / spec §4.2) tells the local-engine factory to inject
// parallel_tool_calls:false; cloud factories ignore it. `cacheKey` is this
// session's id: the ChatGPT-plan factory sends it as the endpoint's
// prompt_cache_key so every step of one session shares a cached prefix
// (chatgpt backend design §4.2); every other factory ignores it. `helper`: a helper agent — the local engine never gives it a chat's slot (slot-pins.ts).
export type ModelFactory = (
  binding: ModelBinding,
  opts?: { serialToolCalls?: boolean; onPrefillProgress?: (p: PrefillProgress) => void; cacheKey?: string; helper?: boolean },
) => Promise<LanguageModel>;

// One collected tool-call from a step's stream (input already PARSED to an
// object by streamText — see the ai@7 contract test).
interface ParallelToolCallMetadata {
  itemId: string; toolCallId: string; toolName: string; input: string; index: number; count: number;
}
interface ToolCall {
  toolCallId: string; toolName: string; input: any;
  parallelToolCall?: ParallelToolCallMetadata;
}
// Normalized per-step usage (v7's nested cache details flattened into our fixed
// transcript usage shape).
interface StepUsage {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number;
  /** Thinking tokens, a SUBSET of outputTokens (pi Usage.reasoning; opencode, Hermes agree). Absent = provider did not say. */
  reasoningTokens?: number;
}
// What one consumed step returns to the loop.
interface StepResult {
  text: string; toolCalls: ToolCall[]; usage: StepUsage;
  requestAnchor?: Omit<UsageAnchor, 'inputTokens'>;
  /** Only provider-reported counters; never includes the output-char fallback in usage. */
  measuredUsage?: StepUsage;
  /** Both prompt and completion totals are known, so a priced total/context is meaningful. */
  completeMeasuredUsage?: boolean;
  finishReason: string | undefined; interrupted: boolean;
  /** The stream attempt that produced this step, so the turn loop can tell the
   *  accepted-history capture what became of it. Module-private by construction
   *  (StepResult is not exported) — nothing outside this driver sees an attempt id. */
  attempt: AttemptId;
  /** Completed, allowlisted SDK assistant messages. Empty for non-Responses
   * models and interrupted/abandoned attempts; local tool messages never enter. */
  responseMessages: ModelMessage[];
  /** The SDK's finished assistant messages for THIS step, unfiltered (thinking blocks, signatures, partial
   *  tool calls included). Read only by reasoning-history.ts: the history keeper and carryableReasoning(),
   *  which the recovery helper uses for a thinking-only cut-off. Empty when interrupted or not fetched. */
  rawResponseMessages?: ModelMessage[];
  /** What the PROVIDER itself says this one request cost, in USD — OpenRouter
   *  reports it on every response (pricing.ts's openRouterCostExtractor).
   *  `undefined` means the provider reported nothing, which is every other
   *  provider and must never be read as $0. Deliberately NOT on StepUsage:
   *  that is the fixed transcript token shape, and this is a dollar figure
   *  from a different source. */
  providerCostUsd?: number;
  /** True when this step's saved assistant message carries its thinking into the next request (context-meter.ts). */
  reasoningReplayed?: boolean;
  servedBy?: string; // card #69: company OpenRouter says served this request; diagnostic only
  /** Milliseconds from this step's FIRST real output chunk to the end of its
   *  stream — i.e. time actually spent generating. Excludes prefill (before the
   *  first chunk) and everything outside the stream (tool execution, permission
   *  waits). 0 when the step produced no output. */
  generationMs: number;
  /** Preparing cards this step put on screen whose tool call never COMPLETED
   *  (tool-input-start with no matching 'tool-call' part — announced, then
   *  dropped as malformed/truncated). Carried out of the stream so the
   *  empty-step retry in the turn loop can withdraw them: the step re-runs
   *  INSIDE the same turn, so endTurn's reaping never fires and an orphaned
   *  card would spin beside the retry's own cards until the turn ends (the
   *  same reason the manual-Retry and stall-retry paths withdraw theirs). */
  pendingPreparing: { toolCallId: string; toolName: string; chars: number }[];
  /** The part ids this step's visible TEXT streamed under (reasoning excluded).
   *  The empty-step retry discards them when the step's text was whitespace
   *  only — see the dropPart emit at that retry for why. */
  textPartIds?: string[];
  /** The thinking text this step streamed ('' when hidden), and whether it carried a signature or
   *  encrypted payload (so a cut-off block cannot be sent back). Recovery reads both (truncation-recovery.ts). */
  reasoningText?: string;
  reasoningSigned?: boolean;
}

// v7 stream parts carry the chunk in .text (verified against ai@7.0.22:
// TextStreamTextDeltaPart / TextStreamReasoningDeltaPart both expose `.text`).
// Read through ONE accessor so any future field rename stays here. The
// `?? part.delta` fallback is for the RAW LanguageModelV4 stream-part shape
// (which uses `.delta`) — the transformed fullStream we iterate here only ever
// carries `.text`, so `.delta` never actually fires; it's belt-and-suspenders.
function deltaText(part: any): string { return part.text ?? part.delta ?? ''; }

// AI SDK finishReason -> CC transcript stopReason names (the bubble footer
// gate filters 'end_turn' as the normal case).
function mapStopReason(finishReason: string | undefined): string {
  switch (finishReason) {
    case 'stop': return 'end_turn';
    case 'length': return 'max_tokens';
    case 'content-filter': return 'refusal';
    default: return finishReason ?? 'unknown';
  }
}

// The finishReason shapes that mean "the provider claims an orderly finish" —
// the only shapes eligible for the empty-step retry (spec 2026-08-21). Kept
// HERE, next to mapStopReason, so the two finishReason vocabularies stay one
// list: a reason added to the switch above must be classified here too, or
// empty steps with that reason silently lose the retry.
// 'tool-calls' is deliberately included: with ZERO parsed calls it means the
// stream announced tool use but every call was dropped as malformed/truncated
// (fragments are discarded at the tool-input part handlers) — nothing ran,
// nothing rendered, so it is the same degenerate shape as a bare 'stop' and a
// retry is exactly right. 'length' (truncation) and 'content-filter' (refusal)
// stay excluded so their honest mappings are never masked by a retry.
// 'error' (2026-10-21) is the AI SDK's mapping of Gemini's MALFORMED_FUNCTION_CALL:
// the model emitted a tool call that did not parse — the same dropped-call shape.
const ORDERLY_EMPTY_FINISHES = new Set(['stop', 'unknown', 'other', 'tool-calls', 'error']);

/** Widening advice per tool, in that tool's OWN vocabulary.
 *
 *  WHY (2026-08-06, Task 18): this path appended "Re-run with offset/limit, or
 *  use Grep" to EVERY oversized tool result, including Bash and WebSearch,
 *  which accept neither parameter. It is the same defect the bounds contract
 *  removed from the defineTool path (tools/registry.ts) — and it fires
 *  precisely when output is largest, so it was the most likely advice a model
 *  would ever act on. Two models testing the harness followed it into a dead
 *  end. Tools absent from this map get a bare statement with no advice, which
 *  is the honest fallback per docs/error-message-standards.md — never a guess. */
const FIT_MORE_HINT: Record<string, string> = {
  Read: 'Re-run with a narrower offset/limit window',
  Bash: 'Re-run piping through head, tail, or wc -l',
  Grep: 'Re-run with a narrower pattern or output_mode: "count"',
  Glob: 'Re-run with a narrower glob pattern',
  WebSearch: 'Re-run with a narrower query',
  WebFetch: 'Fetch a more specific URL or section',
};

// Shrink a role:'tool' message's result text to fit `maxChars`, splitting the
// allowance evenly when one message carries several results. Used only by
// fitToContext's oversized-tail salvage — the ordinary path never rewrites
// content. The trailing notice matters: without it a model reads a hard-cut
// file as complete and confidently answers from a fragment. Exported so Task
// 18's tests can drive it directly without recreating a whole oversized
// history through fitToContext.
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
      // Sibling of pruneToolOutputs' content branch (compaction.ts) — this is
      // the LAST-RESORT salvage path (fitToContext's oversized-tail fallback,
      // the step immediately before a provider 400), and until this branch
      // existed it was the one sizing path that could not reclaim anything
      // from an image: the `typeof value !== 'string'` check below let a
      // content-output tool result pass through completely untouched. Collapse
      // it the same way prune does — text kept, file part dropped, a named
      // note in its place — including the same guard (only claim an image was
      // dropped when a file part is actually present), so the two paths can't
      // silently drift on what counts as "an image output".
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
      // Derived from the RESULT'S OWN toolName, not a shared default — see
      // FIT_MORE_HINT above. Nothing is appended when the tool isn't in the map.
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

// Turn a caught provider/SDK error into the most ACTIONABLE message we can show
// (docs/error-message-standards.md — surface the real detail, never a generic
// wrapper). The AI SDK wraps a provider HTTP failure as AI_APICallError (with
// `.statusCode` + a `.responseBody` JSON string) and its retry layer as
// AI_RetryError (with `.lastError`). The bare `.message` is useless
// ("Provider returned error" / "Failed after 3 attempts") — the real, usually
// user-fixable detail lives in the body. OpenRouter, for example, nests the
// upstream reason at `error.metadata.raw` (e.g. "<model> is temporarily
// rate-limited upstream. Please retry shortly, or add your own key…").
// A "message" that is blank, or is the literal text '[object Object]', carries
// zero information — the second case is what a naive `String(nonError)` or
// `${nonError}` template interpolation produces (confirmed: runStreamOnce used
// to do exactly that before the 2026-08-10 fix, and produced this literal
// string as a real session-error's ENTIRE text). Treat both as "no message"
// rather than parroting either back — error-message-standards.md requires
// every user-facing error to be specific+accurate OR general+non-committal;
// '[object Object]' is neither.
function isUsableMessage(s: unknown): s is string {
  return typeof s === 'string' && s.trim().length > 0 && s.trim() !== '[object Object]';
}

export function describeProviderError(err: any): string {
  // A thrown value isn't always an object at all — `throw 'rate limited'` is
  // legal JS and describeProviderError must not turn that into the generic
  // fallback when the string itself is the real, useful detail.
  if (typeof err === 'string') {
    return isUsableMessage(err) ? err.trim() : 'The model request failed.';
  }
  const api = err?.lastError ?? err;            // unwrap the retry wrapper
  const status = api?.statusCode ?? api?.status;
  let detail: string | undefined;
  // responseBody is usually a JSON string; some providers pre-parse into `.data`.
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
    // The engine's own load-failure sentence is already complete: no status suffix (round 3).
    return status && errObj?.type !== 'model_load_failed' ? `${detail.trim()} (provider error ${status})` : detail.trim();
  }
  // No structured detail (network error, etc.) — the SDK message beats nothing,
  // as long as it's not itself the poisoned '[object Object]' literal.
  const sdkMessage = api?.message ?? err?.message;
  return isUsableMessage(sdkMessage) ? sdkMessage.trim() : 'The model request failed.';
}
// Back-filled into a tool-result when a turn is interrupted mid-step (during a
// permission ask). Every collected tool-call MUST get a matching tool-result or
// the persisted history ends on a dangling tool_call that provider APIs reject.
const CANCELED_TOOL_TEXT = 'Canceled: the user interrupted this action.';

// Returned to the model when the user closes an AskUserQuestion card without
// answering. The OLD copy ("Continue with your best judgment") invited the model
// to guess and keep working — which is the behavior this replaces. This states
// the outcome instead: the user has taken the turn back. It is a real tool
// result (pairing holds); the driver stops the loop right after recording it.
// Spec: youcoded-dev/docs/archive/specs/2026-08-13-dismiss-ends-turn-design.md
const DISMISSED_TOOL_TEXT =
  'The user closed this question without answering and took over. Stop here and wait for their next message.';

// Returned when an interactive ask is refused by a POLICY rather than a person
// (childAskPolicy, the harness evaluator's fixture jail). Unlike a human
// dismissal this does NOT end the turn — the policy's meaning is "you may not
// ask, carry on and finish", and the evaluator's wrap-up turn depends on the
// model answering after exactly this refusal.
const REFUSED_ASK_TEXT =
  'The user dismissed the question without answering. Continue with your best judgment, or ask differently in plain text.';

// Back-filled into the still-un-executed calls of a step that ended because the
// user dismissed a question. Deliberately NOT CANCELED_TOOL_TEXT: that says "the
// user interrupted this action", and the user did not interrupt — a wrong cause
// in a message the model reads is worse than a vague one.
const NOT_RUN_TOOL_TEXT = 'Not run: the turn ended when the user closed the question.';

// stopReason for that orderly stop. AssistantTurnBubble maps it to the
// "Question closed — waiting for you." footer, so a dismissed turn can't be
// mistaken for a session that silently died.
const DISMISSED_STOP_REASON = 'question_dismissed';

/** Driver-private "record this result, THEN end the turn" wrapper.
 *
 *  WHY this is not a flag on ToolResultPayload: that type is what EVERY tool
 *  returns, so an `endsTurn` field there would let any tool end a turn — a far
 *  bigger promise than this change makes. Only runOneTool's interactive branch
 *  constructs this, and ToolResultPayload has no `kind` property, so the loop
 *  can narrow on `'kind' in payload` with no ambiguity. */
type EndTurnResult = { kind: 'end-turn'; payload: ToolResultPayload };

// Streaming inactivity watchdog (native runtime). The abort-race below only
// breaks the stream on a USER interrupt — a provider that holds the socket open
// but stops emitting (OpenRouter keep-alive pings while an upstream stalls, or a
// half-open connection after a network/suspend blip) sends no chunk, no finish,
// and no error, so the turn would hang forever with the "Thinking" spinner up
// and ESC the only escape. The watchdog bounds that silence: warn the user after
// STALL_WARNING_MS, then act after a further STALL_RETRY_COUNTDOWN_MS grace.
const STALL_WARNING_MS = 60_000;          // silence tolerated before we warn
const STALL_RETRY_COUNTDOWN_MS = 15_000;  // grace after the warning before acting
/** Min gap between argument-progress emits, PER tool call. The preparing card
 *  only has to prove the stream is alive; a per-chunk emit would spam desktop
 *  IPC, the remote WebSocket, and the Android bridge for no extra information.
 *  Same reasoning as the promptProcessing throttle (lastPrefillEmitAt). */
const TOOL_PREPARING_EMIT_MS = 300;
// consumeStep's retry sentinel. TWO producers return it, safe for different
// reasons: (1) the AUTOMATIC retry, whose guard is `!emittedAny &&
// isFirstAttempt` — nothing COUNTABLE (text, reasoning, or a completed tool
// call) has streamed on the first attempt. NOT the same as "nothing has
// streamed at all": tool-input-delta (argument fragments) deliberately never
// sets emittedAny, so a first-attempt stall after minutes of tool-argument
// text takes this branch too, even though real bytes did arrive — safe
// anyway, because nothing has EXECUTED and nothing is on screen or in
// emittedPartIds to collide with; (2) the MANUAL Retry, fired from a parked
// step where content already streamed — safe ONLY because that branch emits
// `dropPart` first, erasing the abandoned text before the re-run's deltas can
// land on the same partIds and merge with it.
const STALL_RETRY = Symbol('stall-retry');
// Thrown when silence outlasts the countdown AND a retry isn't safe (content
// already streamed, or the one allowed retry was already spent). Routes through
// send()'s catch → session-error. Message is specific + accurate (we KNOW it's a
// timeout — docs/error-message-standards.md: never guess an unverified cause).
export class StreamStallError extends Error {
  /** `phase` distinguishes the two very different silences this watchdog sees.
   *  Saying "stopped responding" while a local model is still reading a large
   *  prompt is a guessed cause — it never started, and nothing is wrong. */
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

// Time-to-FIRST-token is a different animal from a mid-stream gap, and conflating
// them is what made a healthy local model look dead (Destin, 2026-07-26: a 25k-token
// ROADMAP.md prompt tripped the 75s watchdog while llama.cpp was still doing prefill).
//
// Prefill cost scales with prompt size and hardware. Rather than guess a throughput
// per backend, allow a floor plus a conservative per-token budget: PREFILL_MS_PER_TOKEN
// assumes only ~50 tokens/sec of prompt processing, far below what any real setup
// manages, so the watchdog stays a genuine liveness check without ever calling a
// working model dead. Bounded so a truly hung server still surfaces.
//
// Applied to EVERY provider, not just local: a cloud model with a small prompt lands
// at ~the old timeout anyway, and a huge cloud prompt legitimately takes longer too.
// One rule beats a provider branch that has to be kept in sync.
// Only ANNOUNCE prompt processing when the prompt is big enough that the wait
// could plausibly look like a hang. Emitting a "reading your prompt" heartbeat
// for a 30-token turn would flicker for a few hundred milliseconds and tell the
// user nothing, while adding an event to every single step of the FROZEN emit
// surface (pinned by harness-session-loop.test.ts's ordering contract).
const PROMPT_PROCESSING_NOTICE_TOKENS = 2_000;
// Covers the silent window BEFORE prefill even starts: llama-server loads the
// model on the first request, and a 122B Q4 is tens of gigabytes off disk. The
// harness gets no signal for that (nothing in here knows about model residency),
// so the base has to be generous enough to sit through it — Destin hit the
// watchdog on a 122B while it was still loading (2026-07-26).
//
// A generous base costs little now that ANY prefill progress re-arms the clock:
// the only genuinely silent window left is the load itself, and a truly dead
// server still surfaces once this elapses with nothing at all having happened.
const PREFILL_BASE_MS = 240_000;
const PREFILL_MS_PER_TOKEN = 20;          // ≈50 tok/s of prompt processing
const PREFILL_MAX_MS = 15 * 60_000;       // a hung server must still surface

export function prefillBudgetMs(promptTokens: number): number {
  const scaled = PREFILL_BASE_MS + Math.max(0, promptTokens) * PREFILL_MS_PER_TOKEN;
  return Math.min(scaled, PREFILL_MAX_MS);
}

/** What a durable accepted-history checkpoint is made of (cache Stage 4). The
 *  host adds the transcript path and the flushed references; nothing here is
 *  message CONTENT beyond the messages themselves, which the store turns into
 *  references rather than copying. */
export interface AcceptedHistorySnapshot {
  revision: number;
  eventUuids: string[];
  transformation: AcceptedHistoryTransformation | undefined;
  messages: ModelMessage[];
  binding: string;
  assemblyDigest: string;
}

// CONCURRENCY PRECONDITION: `send()` is NOT re-entrant. `abort`, `interrupted`,
// and `history` are single-slot per session — a second send() before the first
// resolves would corrupt turn state. Callers MUST serialize sends per session
// (NativeSessionHost does). send() hard-throws on overlap so a wiring bug
// surfaces loudly instead of silently scrambling history.
/** The `injected` label a host notice carries (G-1): the discriminant tells
 *  the renderer which card folds this turn — a Task card (specialist
 *  report), a Bash card (shell-complete), or no card at all (a still-running
 *  mark, shown as a plain system note). One function so runNotice and
 *  spliceNotice can never disagree. */
function injectedLabel(meta?: InjectedMeta): string {
  if (meta?.kind === 'shell') return 'shell-complete';
  if (meta?.kind === 'shell-running') return 'shell-running';
  return 'specialist-report';
}

export class HarnessSession extends EventEmitter {
  private history: ModelMessage[] = [];
  private abort: AbortController | null = null;
  private interrupted = false;
  /** The engine REFUSED the last request as too long while our own estimate said it fit (measured: ~22.6k of 32k).
   *  WHY kept: Summarise pressed on that card must still be able to fall back to the app's own note (standInSummary);
   *  judging only by our estimate left exactly that chat a dead end (final review F1). Cleared by the next turn or summary. */
  private windowRefused = false;
  private _currentUsageProgress: TranscriptEvent | null = null;
  private lastUsageProgressTimestamp = 0;
  /** Latest in-flight root-turn progress event for a late-attaching host window.
   *  Null before a real measurement and after every terminal exit. */
  get currentUsageProgress(): TranscriptEvent | null { return this._currentUsageProgress; }
  // Task 3 — queued mid-run course corrections (postSteer), drained as
  // history-only user messages at the top of the NEXT turn-loop iteration.
  // Anything left here when a turn ends (posted during the final step, too
  // late for another iteration to drain it) is a MISSED steer — surfaced via
  // drainUnappliedSteers() so a caller (runDelegation, Task 6) can report it
  // honestly instead of silently dropping it.
  private pendingSteers: string[] = [];
  // Prompt tokens as of the PREVIOUS step of this turn. Used to report how much
  // context is genuinely NEW — llama.cpp reuses the cached prefix, so only the
  // appended messages actually get prefilled. Reset per turn; 0 means "next step
  // is a full prefill" (first step, or history rewritten by compaction, which
  // invalidates the cached prefix).
  private lastStepPromptTokens = 0;
  /** Running pair for the SESSION-wide cost self-check. The per-turn
   *  check can never fire on a cheap model — a whole turn there costs a
   *  fraction of the comparison floor — but these sums cross it, so a
   *  systematic pricing error shows up where no single turn could show it.
   *  Only turns that had BOTH figures are folded in, so the two sums always
   *  cover exactly the same turns (see pricing.ts for why that matters).
   *
   *  Deliberately NOT reset by /clear or resume: this measures OUR pricing
   *  arithmetic against the provider's bill, which is a property of the code,
   *  not of the conversation. On resume it simply starts again from the turns
   *  this process runs — the check is continuous, not a per-session report. */
  private sessionCostTotals: SessionCostTotals = NO_SESSION_COST_TOTALS;
  /** The gap the last session line reported, or null if none has been logged.
   *
   *  NOT a one-shot flag (which is what this was until the review of 51e8b80e).
   *  Once the sums disagree they keep disagreeing, so repeating an identical
   *  warning every turn would bury the finding — but stopping after one line
   *  goes permanently DEAF on a cheap model, where the per-turn line is below
   *  the comparison floor forever and can report nothing later either. Keeping
   *  the last figure lets the next line fire only when the gap has got
   *  materially WORSE (COST_GAP_RELOG_FACTOR), which is a different fault
   *  rather than a repeat of the reported one. */
  private lastLoggedSessionCostGap: number | null = null;
  /** The same relog ladder, per model — see `SessionCostTotals.byModel` for
   *  why the session line alone goes deaf across a model swap (2026-09-16). */
  private lastLoggedModelCostGap = new Map<string, number>();
  binding: ModelBinding;
  /** Identity stamped by the provider factory (provider/model/non-secret account).
   * A refreshed account can change this without a host setBinding call. */
  private continuationBinding: string | undefined;
  /** The identity a RESTORED history was accepted under, kept beside the live
   *  one because a resumed session has not dispatched yet: until the first
   *  factory runs there is nothing else to publish a checkpoint against, and a
   *  checkpoint published under the wrong identity is one that would later be
   *  replayed to a backend that never issued its ciphertext. */
  private seededContinuationBinding: string | undefined;
  /** Which transcript events the CURRENT history is accepted from (cache Stage 4).
   *  Every `this.history` mutation below reports here — see accepted-history-capture.ts. */
  private capture = new AcceptedHistoryCapture();
  // Positional provenance for portable tail cuts. Never infer an index from the
  // capture's flat list: one assistant/tool message can consume several events.
  private historyOrigins: Array<string[] | null> = [];

  /** First event of a retained suffix, only when the entire map is aligned and
   *  the cut begins at a distinct, event-backed message. No guessed resume point. */
  firstEventForCut(cut: number): string | null {
    if (!Number.isInteger(cut) || cut < 0 || cut >= this.history.length ||
        this.historyOrigins.length !== this.history.length) return null;
    const firstMessage = this.history[cut];
    if (firstMessage.role === 'tool' && Array.isArray(firstMessage.content)) {
      // WHY: a result alone cannot start a replayable suffix when its call was
      // retired. Normal cut selection avoids this; the public lookup must also
      // fail closed if a caller supplies an unsafe index.
      const resultIds = new Set(firstMessage.content.filter(part => part.type === 'tool-result').map(part => part.toolCallId));
      if (this.history.slice(0, cut).some(message => message.role === 'assistant' &&
          Array.isArray(message.content) && message.content.some(part =>
            part.type === 'tool-call' && resultIds.has(part.toolCallId)))) return null;
    }
    const origins = this.historyOrigins[cut];
    const first = origins?.[0];
    // WHY: a replay from this UUID must recover the WHOLE kept suffix. A
    // synthetic steer/rule anywhere after it has no event and would disappear.
    if (!first || this.historyOrigins.slice(cut).some(part => !part?.length || part.some(uuid => !uuid)) ||
        this.historyOrigins.slice(0, cut).some(previous => previous?.includes(first))) return null;
    return first;
  }
  /** The user-role event that opens the kept tail's turn, for the chat's dimming.
   *  WHY: the marker lands AFTER the kept tail, so "dim everything above the
   *  marker" faded messages the model still sees. A tail that starts inside a
   *  turn keeps that whole turn bright (the conservative side). null when that
   *  turn's opener is the previous summary or not event-backed: the renderer
   *  then leaves its previous fade line where it was rather than guess. */
  retainedTurnStart(cut: number): string | null {
    if (this.historyOrigins.length !== this.history.length) return null;
    for (let i = Math.min(cut, this.history.length - 1); i >= 0; i--) {
      const message = this.history[i];
      if (message.role !== 'user') continue;
      if (typeof message.content === 'string' && message.content.startsWith('[Earlier conversation summary]\n')) return null;
      // A project-rule injection has no event and no chat entry — look past it.
      const uuid = this.historyOrigins[i]?.[0];
      if (uuid) return uuid;
    }
    return null;
  }
  /** The most recent stream attempt, for the ONE acceptance decision that happens
   *  outside the turn loop: send()'s catch, which pushes in-flight partial text
   *  after the step threw and so never saw a StepResult. */
  private lastAttempt: AttemptId | undefined;

  // Tool runtime state. readRegistry + todos are per-SESSION runtime
  // state — NOT persisted transcript. seedHistory() clears both on resume.
  private toolByName: Map<string, NativeTool>;
  private readRegistry = new Map<string, string>();  // canonical path → content fingerprint at last Read (tools/file-fingerprint.ts)
  /** G-11 (2026-08-26 tools investigation) — what Read has already served this
   *  session (`path|offset|limit` → fingerprint + which call). Only after
   *  verifying current bytes does Read say "the content you already have is current"
   *  instead of the content. That sentence is only true while the earlier
   *  result is still in the model's view, so this is cleared at EVERY site that
   *  discards or shrinks history: seedHistory (resume), clearHistory (/clear),
   *  maybeCompact (any prune — prune slices old tool outputs to 2,000 chars, so
   *  a long Read result may no longer be whole — or summarize), and compactNow.
   *  Same KNOWN GAP as shownImages below: fitToContext trims the OUTGOING
   *  request without touching `this.history`, so on a very small context window
   *  a Read result can scroll out of view while this map still vouches for it.
   *  Compaction fires at 75% of the window, well before fitToContext has to
   *  trim, so in practice the map is cleared first; the residual exposure is
   *  the same narrow tiny-window case documented for shownImages. */
  private servedReads = new Map<string, ServedRead>();
  /** Skill repeat guard (ToolContext.servedSkills): cleared wherever servedReads is, same reason. */
  private servedSkills = new Set<string>();
  /** 1-based running count of tool calls dispatched — lets Read say "N calls ago". */
  private toolCallCount = 0;
  private bashOutputReadsThisTurn = 0;   // G-1 per-turn cap, reset in beginTurn
  private todos: ToolContext['todos'] = [];
  /** Scoped-persistence shell cwd (ROADMAP 2026-07-17): where the next Bash call
   *  starts. null → the session root. Session runtime like readRegistry/todos —
   *  never persisted to the transcript, so it resets on resume. */
  private shellCwd: string | null = null;
  /** Opt-in env persistence (17/17 harness reviews, four rounds 2026-08-01
   *  through 2026-08-09): vars a `persistent_env: true` Bash call captured.
   *  Mirrors shellCwd exactly — same "session runtime, resets on resume"
   *  contract, same reason (never persisted to the transcript). */
  private shellEnv: Record<string, string> | null = null;
  /** Ephemeral, root-only approval across all outside folders; never serialized. */
  private externalEditsAllowed = false;
  /** Q-2: "Allow for this chat" on an edit card — edits and new files INSIDE the project are allowed until this
   *  conversation ends. Memory-only, root-only (a helper never holds a chat-wide grant), reset on resume; never
   *  written to permissions.json. Path guards (secrets, outside the project) and the saved-permissions floor still
   *  ask first: it only quiets the ordinary "may I change this file?" card. */
  private editsAllowedForChat = false;
  /** Card #207: "Allow for this chat" on a comment tool's outside-file ask.
   *  Covers comments on ANY outside plain file (Destin chose any-file over
   *  per-folder, 2026-10-29), never the files themselves; same memory-only,
   *  root-only, reset-on-resume contract as externalEditsAllowed. */
  private outsideCommentsAllowed = false;
  /** Ask-first websites: sites (shared/site-key.ts) the person said Yes to in this
   *  chat, so a second page on the same site does not ask again. Memory-only and
   *  reset on resume like the grants above. A helper writes only its OWN set; it
   *  also reads its parent's (opts.parentApprovedSites), never the other way. */
  readonly approvedSites = new Set<string>();
  private adminCommandsAllowed = false; // memory-only consent, never serialized
  private retryDelays: number[];
  // Resolved capability profile. Drives the doom-loop window + tool
  // attachment; re-assigned by setBinding on a mid-session model swap.
  private profile: CapabilityProfile;
  /** Rule dedupe survives turns, but is reconciled after history rewrites. */
  private readonly injectedTriggerIds = new Set<string>();
  private retainedTriggerMessages = new Set<string>();

  private reconcileTriggerVisibility(): void {
    this.injectedTriggerIds.clear();
    this.retainedTriggerMessages = retainedRuleMessages(this.history);
  }
  /** Delivered-image dedupe: canonical path → { mtimeMs at delivery, the tool
   *  call whose result carried the image }. A model that
   *  re-Reads the SAME unchanged file gets "already visible" text, not a second
   *  ~1.6k-token copy; a CHANGED file (new mtime) is delivered again. Cleared on
   *  every site that DISCARDS entries from `this.history` itself — resume
   *  (seedHistory, alongside readRegistry), /clear (clearHistory), compaction's
   *  summarize step (maybeCompact/compactNow), and compaction's PRUNE step when
   *  it actually collapses an image output (same two call sites, gated on a
   *  countImageOutputs before/after diff so an ordinary text-only prune doesn't
   *  pay for it) — because every one of those DROPS entries the cache is
   *  vouching for. A stale entry after a drop doesn't just cost a redundant
   *  re-Read: it makes the dedupe note ITSELF false ("already visible earlier
   *  in this conversation" when it no longer is), permanently, until an
   *  unrelated mtime change happens to reset it. The re-Read this forces after
   *  a clear is not free — a second ~1.6k-token copy of an image that may still
   *  be sitting in surviving history — but that is the safe failure direction:
   *  over-delivery costs tokens, the bug it replaces cost correctness.
   *
   *  KNOWN GAP (2026-08-11 review; closed 2026-09-23, see the end of this block): the
   *  list above is every site that discards from `this.history`. It is NOT
   *  exhaustive over every way the MODEL's effective view of history can
   *  shrink — fitToContext trims oldest messages for the OUTGOING REQUEST
   *  only, leaving `this.history` itself untouched, so an image can scroll out
   *  of what the model actually sees while this cache still vouches for it: a
   *  permanently false "already visible" note plus silent permanent
   *  non-delivery of that file.
   *
   *  Reachability, worked through so a future session doesn't have to re-derive
   *  it: compaction's trigger uses REAL last-step input tokens, but that value
   *  is 0 at the first step of every turn, so planCompaction falls back to
   *  estimating the UN-TRIMMED history at that moment — meaning at each turn
   *  boundary compaction sees the true size and fires. That's the load-bearing
   *  mitigation. For large context windows the two mechanisms then agree:
   *  anything old enough for fitToContext to trim is old enough that prune
   *  already collapsed it, tripping the countImageOutputs clear above. They
   *  disagree only when the prune-protected window is bigger than
   *  fitToContext's budget, which needs a context window under roughly 8,500
   *  tokens AND supportsVision: true — which for a local engine now happens
   *  whenever the router reports a paired vision projector (design §E5). It
   *  used to require an explicit registry entry, and NO registry entry has
   *  ever declared one, so this was unreachable on a local model until the
   *  catalog started answering. The live exposure is now any downloaded local
   *  vision model with a very small context window — do not read the old
   *  "narrow" framing off this comment when triaging it.
   *
   *  CLOSED (2026-09-23): each entry now remembers WHICH tool call carried the
   *  image, and fitToContext ends by dropping every entry whose call is no
   *  longer in the window it is about to send (`reconcileShownImages`). The
   *  cache can therefore only vouch for what the model actually just saw. Two
   *  narrower fixes were considered and rejected when fitToContext ran on EVERY
   *  request: an unconditional clear there defeats dedupe entirely, and a
   *  count-diff there (mirroring the prune sites) latches permanently true the
   *  moment history outgrows the context window. (Since master's compaction
   *  work, fitToContext runs only on the legacy reopen path — an old rebuilt
   *  reopen whose summary could not fit; see runStreamOnce's legacyReopenFit
   *  guard. Ordinary requests send the accepted history untrimmed.) */
  private shownImages = new Map<string, { mtime: number; toolCallId: string }>();
  /** Read-only view of the resolved profile. The host needs the injection budget
   *  to size a /skill-name body, and re-resolving it there would risk drifting
   *  from what this session actually runs with (setBinding can have changed it). */
  get profileSnapshot(): Readonly<CapabilityProfile> { return this.profile; }
  private get maxOutputTokens(): number {
    const base = this.profile.outputCap ?? this.opts.harness.limits?.maxTokens ?? 4096;   // provider policy, else manifest
    // WHY: after OpenRouter's "can only afford N" or a "max_tokens too large" refusal the cap is lowered for the rest of
    // this turn (output-cap-retry.ts); never raised above the profile's own cap.
    return this.turnCapOverride !== undefined ? Math.min(base, this.turnCapOverride) : base;
  }
  /** The reply cap this step asks for: a recovery's boost when one is set, never above a cap the provider lowered this turn. */
  private get requestedCap(): number {
    const o = this.stepOptions.maxTokensOverride;
    return o !== undefined ? Math.min(o, this.turnCapOverride ?? Infinity) : this.maxOutputTokens;
  }
  /** A reply cap a provider refusal lowered, for the rest of the current turn only (cleared when the next turn starts). */
  private turnCapOverride: number | undefined;
  /** What the failed stream attempt that just threw had spent: null when it never produced a chunk (an HTTP-level
   *  refusal is not billed). Set by consumeStep, read by withRetry; estimates, since a failed stream reports no usage. */
  private attemptSpend: (() => { inputTokens: number; outputTokens: number } | null) | null = null;
  /** Estimated usage of attempts that failed and were retried; folded into the turn's total (plan §4: "count failed
   *  attempts' usage"), so the status bar does not under-report what retries cost. */
  private failedAttemptUsage = { inputTokens: 0, outputTokens: 0 };
  private takeFailedAttemptUsage(): { inputTokens: number; outputTokens: number } {
    const u = this.failedAttemptUsage; this.failedAttemptUsage = { inputTokens: 0, outputTokens: 0 }; return u;
  }
  /** Options for the step now being requested; set by the turn loop (recovery) and read by runStreamOnce. */
  private stepOptions: StepOptions = {};
  /** The last turn ended because thinking used the whole allowance; Keep going then starts with thinking off and a bigger cap. */
  private thinkingCutoffEnded = false;
  private resumeThinkingOff = false;
  /** An edge cap the PROVIDER named (Anthropic's 2000 px past 20 pictures), kept so later
   *  pictures shrink up front. Not persisted (a reopen relearns it); cleared on a model switch. */
  private tightenedEdgePx: number | null = null;
  /** The ONE picture-limit read (send, Read, attachments): profile ∩ named cap. */
  get imageLimits(): ImageLimits { return withEdgeCap(this.profile.imageLimits, this.tightenedEdgePx); }

  // How full this session's context window is right now, in tokens — the SAME
  // number the turn-complete usage payload reports (see the emit site near the
  // end of send()), kept on the instance so a caller can read it BETWEEN turns.
  //
  // WHY this exists (Task 7, specialists): sizing a specialist's report against
  // the parent's remaining headroom needs the parent's occupancy, and main has
  // no per-session usage cache — the old one was deliberately deleted
  // (ipc-handlers.ts, near the noteModelUsed wiring) and the StatusBar's own
  // context gauge is renderer-side, computed from the event it receives.
  //
  // WHY NOT usage.inputTokens: that field SUMS every step of the turn, so it
  // re-counts the whole history once per step (a 5-step turn reports ~5x the
  // real occupancy — Destin, 2026-07-28). The last step's prompt already
  // contains everything, so lastIn + lastOut is the honest "how full".
  private _contextUsedTokens: number | null = null;
  private usageAnchor: UsageAnchor | null = null;
  private failedCompactionRevision: number | null = null;
  private overflowOutputStarted = false;
  private legacyReopenFit = false;
  private summaryInputCannotFit = false;
  private activeSizingTools: Record<string, { description?: string; inputSchema?: unknown }> | null = null;
  /** Tokens occupying this session's window after its last COMPLETED step. Mid-
   *  turn it is stale by at most one step, which is fine for a budget heuristic
   *  — the alternative is a per-step event nobody else needs.
   *
   *  Fix (Task 7 review): this used to return raw `_contextUsedTokens`, which
   *  stays null forever for a usage-silent provider (local models that don't
   *  report token counts) — that made the headroom report cap silently never
   *  fire for exactly the models that need it most. The turn-complete emit
   *  site (near :1528, in send()) already falls back to estimateContextTokens()
   *  in that case; mirror it here so this accessor and that payload never
   *  disagree. Only returns null if the estimate itself were ever unavailable
   *  (it isn't today — chars/4 always produces a number). */
  get contextUsedTokens(): number | null {
    if (this.usageAnchor) return requestOccupancy({
      history: this.history, identity: this.requestSizingIdentity(), revision: this.capture.revision,
      fixedCost: this.requestFixedCost(), anchor: this.usageAnchor,
    }).tokens;
    return this._contextUsedTokens ?? this.estimateContextTokens();
  }
  /** This session's resolved context window in tokens (null when no source
   *  could answer). Paired with contextUsedTokens: "remaining" needs both, and
   *  the session is the only place that tracks the CURRENT one — setBinding
   *  re-resolves it on a mid-session model swap. */
  get contextWindowTokens(): number | null { return this.opts.contextLength ?? null; }

  // Ids of MCP servers left off the LAST buildAiTools() pass for budget reasons
  // — recomputed every call, so a UI reading this after buildAiTools
  // always sees the CURRENT reason, not a stale one from a prior model/binding.
  private _droppedMcpServers: string[] = [];
  /** Read-only view for the UI (a later task wires the actual surface — this
   *  task only guarantees the field exists and is accurate). Empty when every
   *  configured MCP server fit the budget. */
  get droppedMcpServers(): readonly string[] { return this._droppedMcpServers; }

  // Tool names CURRENTLY attached by syncMcpTools (not merely name-prefixed
  // "mcp__*") — tracked rather than pattern-matched so a tool that HAPPENS to
  // be named like an MCP tool but was placed in toolByName some other way
  // (e.g. harness-raw-schema.test.ts injects one directly via `extraTools` to
  // test schema passthrough in isolation, with opts.mcpServers empty) is never
  // touched by this sync. Only opts.mcpServers is this method's domain.
  // (Fix pass 1 / Finding 5: moved up here with the rest of the Task 6 MCP
  // fields — it was declared mid-class, between unrelated methods.)
  private mcpToolNames = new Set<string>();
  /** Fix pass 1 / Finding 4: the (budget, servers-array-identity) pair
   *  syncMcpTools last computed itself against — its cheap dirty-check. undefined
   *  until the first sync runs. See syncMcpTools' header for why this exists. */
  private mcpSyncedFor: { budget: number; servers: ReadyServer[] | undefined } | undefined;

  /** This chat's thinking policy (reasoning/session-policy.ts): picks the provider options for every request. */
  private reasoningPolicy: SessionReasoning;
  // WHY no public per-step effort field (review F12): `stepOptions.stepEffortOverride` is the single source of a one-step override.

  constructor(private opts: HarnessSessionOpts, private modelFactory: ModelFactory) {
    super();
    this.binding = opts.binding;
    this.reasoningPolicy = new SessionReasoning(opts.reasoning, () => this.profile.providerType, () => this.binding);
    this.toolByName = new Map((opts.tools ?? []).map((t) => [t.name, t]));
    this.retryDelays = opts.retryDelays ?? TEMPORARY_RETRY_DELAYS_MS;
    this.profile = opts.profile ?? CLOUD_DEFAULT;
  }

  /** restoreMode distinguishes rebuilt histories from exact accepted prefixes.
   *  Legacy defaults: no seed reconstructs; a seed preserves an exact prefix. */
  seedHistory(messages: ModelMessage[], seed?: AcceptedHistorySeed & {
    continuationBinding?: string; messageOrigins?: Array<string[] | null>;
    restoreMode?: 'exact' | 'reconstructed';
  }): void {
    this.history = messages;
    // WHY tag restored/rebuilt thinking with the route it was accepted under: dropForeignThinking treats an
    // untagged thinking block as foreign (a copied message loses its tag and must fail SAFE), so without
    // this a resumed chat would lose its kept thinking on the first request.
    const seededKey = seed?.continuationBinding ?? thinkingRouteKey(this.thinkingRoute());
    for (const message of messages) if (holdsThinking(message)) tagThinkingRoute(message, seededKey);
    this.reconcileTriggerVisibility();
    // WHY: only event-by-event origins prove a portable resume cut.
    const known = new Set(seed?.eventUuids ?? []);
    this.historyOrigins = seed?.messageOrigins?.length === messages.length &&
      seed.messageOrigins.every(part => part === null || part.every(uuid => known.has(uuid)))
      ? seed.messageOrigins.map(part => part ? [...part] : null)
      : messages.map(() => null);
    // WHY: UUID/origin capture also seeds rebuilds; only restoreMode proves an exact accepted prefix.
    this.legacyReopenFit = (seed?.restoreMode ?? (seed ? 'exact' : 'reconstructed')) === 'reconstructed';
    this.failedCompactionRevision = null;
    this.usageAnchor = null;
    this._contextUsedTokens = null;
    this.capture.reset(seed);
    // WHY both: the restored ciphertext was accepted under THIS identity, so the
    // first dispatch must compare against it and strip on a mismatch — and the
    // published checkpoint must keep naming it until a live factory replaces it.
    this.seededContinuationBinding = seed?.continuationBinding;
    this.continuationBinding = seed?.continuationBinding;
    // Reset-on-resume (spec §2.5 — Task 10 relies on this): a resumed session
    // has NO live read-before-edit state and NO todo list. Those are process/
    // session runtime, never persisted to the transcript. Clearing here prevents
    // a stale mtime (or a leftover todo list) from a prior process from wrongly
    // satisfying the read-before-edit gate on the first edit after resume.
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

  /** Everything a durable accepted-history checkpoint needs, taken atomically
   *  (cache Stage 4). The host reads this at a turn boundary and hands it to the
   *  store; `messages` is a copy because publication continues on an async chain
   *  while the next turn may already be mutating history. */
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

  /** Fingerprint of the request PREFIX this session assembles — what a restored
   *  history would be replayed into. Pure over constructor options and the
   *  current binding/profile, so it is identical before a resumed session's
   *  first turn and at the moment the checkpoint was published; a mismatch is
   *  how the store refuses a history assembled against a different prompt.
   *
   *  WHY opts.tools rather than the live toolByName: that map is re-synced per
   *  turn (Skill catalog, MCP budget). Per-turn tool DESCRIPTIONS change the
   *  prefix without changing whether the accepted history is still valid, and
   *  including them would invalidate every checkpoint whenever a skill was
   *  installed (architecture doc → "Identity strings"). */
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

  /** Host-only initialization: never change a model turn's tool inventory underneath it. */
  setMcpServers(servers: ReadyServer[] | undefined): void {
    if (this.abort) throw new Error('Tool connections cannot change during a model turn.');
    if (this.opts.mcpServers === servers) return;
    // WHY: the host reseeds under the final inventory before opening its send gate.
    this.stripOpenAIContinuation();
    this.continuationBinding = undefined;
    this.seededContinuationBinding = undefined;
    this.opts.mcpServers = servers;
    this.mcpSyncedFor = undefined;
    this.buildAiTools();
  }

  /** Mid-session model swap (next turn uses the new binding). A swap can cross
   *  capability tiers (e.g. cloud → small local), so the host re-resolves the
   *  profile and passes it in; applied only when provided. */
  setBinding(binding: ModelBinding, contextLength?: number | null, profile?: CapabilityProfile,
             pricing?: ModelPricing | null, free?: boolean): void {
    this.opts.assertReady?.();
    const changed = this.binding.providerId !== binding.providerId || this.binding.modelId !== binding.modelId;
    this.binding = binding;
    // WHY: continuation ciphertext is scoped to its original backend/model.
    // Filtering (rather than clearing all history) preserves ordinary text and
    // local call/results while preventing incompatible private parts reaching wire.
    if (changed) this.stripOpenAIContinuation();
    if (changed) this.warmup.cancel();   // it read the old model's copy
    // Caches are model-scoped on every provider, so a real swap makes the next
    // request a known full miss. A same-binding call (a pricing or context
    // refresh) moves nothing and must not claim to.
    if (changed) {
      this.prefixMoved = true;
      this.activeSizingTools = null;
      this.usageAnchor = null;
      this._contextUsedTokens = null; this.tightenedEdgePx = null;   // the new provider may not have that cap
    }
    this.continuationBinding = undefined;
    // WHY only when `changed` (fix pass, review finding 1, then this pass):
    // a real swap makes the OLD identity unquotable — left in place, the seeded
    // one would keep acceptedHistory() reporting the resumed session's ORIGINAL
    // binding after its ciphertext was just stripped and the assembly digest
    // moved to the new model, i.e. a checkpoint labelled with an identity its
    // content no longer descends from. A SAME-binding call is not that: it is
    // ipc-handlers/remote-server re-applying the current model (a context-length
    // or pricing refresh), the strip above correctly does nothing, and the
    // ciphertext stays — so clearing here would downgrade the published identity
    // to the model-only fallback and make the next checkpoint ineligible for a
    // ChatGPT replay it is in fact still valid for. Gated on the SAME flag as
    // the strip so the two can never disagree about what happened.
    if (changed) this.seededContinuationBinding = undefined;
    if (contextLength !== undefined) this.opts.contextLength = contextLength;
    if (profile) this.profile = profile;
    // WHY: a history that fit the old provider must never reach a stricter one. Card #66 f3: only MARKED here (a sync gate noted shrinkable
    // pictures); the next request's maybeCompact SHRINKS (async, resize worker) inside its own turn — no race with a send, the switch stays instant.
    if (profile) this.imagesRefitPending = true;
    // Same applied-only-when-provided shape as contextLength: a swap to a
    // model with no published price must be able to CLEAR a price the old
    // model had, so `null` is a real value here and only `undefined` skips.
    if (pricing !== undefined) this.opts.pricing = pricing;
    if (free !== undefined) this.opts.free = free;
    // WHY: a native switch left no trace in the chat. Emitted, so it is persisted and drawn as the divider Claude Code's gets.
    if (changed) this.emitEvent('model-switch', { model: binding.modelId });
  }

  private stripOpenAIContinuation(): void {
    this.dropThinkingWhere(() => true);
  }

  /** Removes thinking blocks and provider-private options from every assistant message `pred` selects.
   *  WHY one routine (thinking rules 2 and 6): a model switch, an account change, the setting turning off
   *  and a refused-signature heal are all "take the thinking out"; they differ only in WHICH messages.
   *
   *  WHY the `changed` flag (fix pass, review finding 3): this runs on EVERY identity change, including the
   *  very first dispatch of a session that carries no provider-private parts at all. The rewrite always
   *  allocates a new array, so array identity proves nothing — only a part or a message actually
   *  disappearing is a real history change. Bumping the revision for a no-op strip would invalidate a
   *  published checkpoint (and force a republish) for a history that is byte-for-byte what it was. */
  private dropThinkingWhere(pred: (message: ModelMessage) => boolean): void {
    let changed = false;
    const origins: Array<string[] | null> = [];
    this.history = this.history.flatMap((message, index) => {
      if (!holdsThinking(message) || !pred(message)) {
        origins.push(this.historyOrigins[index] ?? null);
        return [message];
      }
      changed = true;
      const next = withoutThinkingMessage(message);
      if (!next) return [];
      origins.push(null);
      return [next];
    });
    this.historyOrigins = origins;
    // A strip rewrites history in place: the messages that survive no longer
    // descend byte-for-byte from the events they were accepted from, so any
    // checkpoint taken before this one is stale.
    if (changed) this.capture.mutated();
  }

  // --- Keeping the model's thinking (plan §1d; pure rules in reasoning-history.ts) ---

  private thinkingRoute(): ThinkingRoute {
    return { providerType: this.profile.providerType ?? 'openai-compatible', providerId: this.binding.providerId, modelId: this.binding.modelId };
  }

  /** The identity kept thinking belongs to: ChatGPT's account-aware string, else provider + model. */
  private continuationKey(model: LanguageModel): string {
    return openAIContinuationBinding(model) ?? thinkingRouteKey(this.thinkingRoute());
  }

  /** Kept unless this route has refused replayed thinking. ChatGPT keeps its own existing path.
   *  WHY no setting any more (Destin, 2026-12-19): no other chat app offers a "remember thinking" switch;
   *  they follow each provider's rules. Turning it off could break DeepSeek and Kimi (they refuse a tool
   *  step whose earlier thinking is missing) and saved little, since it also breaks the provider's cache
   *  of the unchanged conversation. Other models' thinking is still dropped (dropForeignThinking). */
  private keepsThinking(): boolean {
    return this.profile.providerType !== 'chatgpt' && !thinkingRefusedFor(thinkingRouteKey(this.thinkingRoute()));
  }

  /** Rule 2: before a request, thinking from another route (or any thinking, when the route refused it)
   *  leaves the history. ChatGPT is left to its own binding logic. */
  private dropForeignThinking(key: string, chatgpt: boolean): void {
    // WHY the caller says whether the MODEL is ChatGPT (it owns a continuation binding) instead of reading the
    // profile: the binding is what the ChatGPT path itself keys on, so the two can never disagree.
    const keep = this.keepsThinking();
    this.dropThinkingWhere(message => chatgpt
      ? thinkingRouteOf(message) !== undefined && thinkingRouteOf(message) !== key
      : !keep || thinkingRouteOf(message) !== key);
  }

  /** What the host passes to the history rebuild (rule 7): plain-text thinking only, only on a route that
   *  reads it as text, only with the setting on. Signed thinking returns from the private store instead. */
  thinkingRebuildMode(): { reasoning: 'plain' | 'plain-fill' } | undefined {
    if (!this.keepsThinking()) return undefined;
    const route = this.thinkingRoute();
    if (route.providerType !== 'openai-compatible' && route.providerType !== 'local-engine') return undefined;
    return { reasoning: /deepseek|kimi|moonshot/i.test(route.modelId) ? 'plain-fill' : 'plain' };
  }

  /** The assistant message for an accepted step when thinking is kept; `null` = use today's flat message. */
  private keptAssistantMessage(step: StepResult, key: string): ModelMessage | null {
    if (!this.keepsThinking()) return null;
    const content = keptStepContent({
      responseMessages: step.rawResponseMessages ?? [], toolCalls: step.toolCalls,
      finishReason: step.finishReason, route: this.thinkingRoute(),
    });
    return content ? tagThinkingRoute({ role: 'assistant', content } as ModelMessage, key) : null;
  }

  /** What this session's CURRENT model costs to run, as resolved when the
   *  session was created and re-resolved by every setBinding swap above.
   *
   *  WHY expose it rather than re-resolve: NativeSessionHost reads this off a
   *  FINISHED specialist to price its run for the parent (see emitSubagentUsage
   *  below). Re-asking the catalog would be a second, independent answer that
   *  could disagree with the rate the child's own turns were actually priced
   *  at; reading the child's own card makes the two agree by construction. It
   *  also carries `free`, which a bare price lookup cannot produce — telling a
   *  local engine apart from a metered model needs the provider type, which the
   *  host resolved once, here. */
  get priceCard(): { pricing: ModelPricing | null | undefined; free: boolean } {
    return { pricing: this.opts.pricing, free: this.opts.free ?? false };
  }

  /** Report a finished specialist's TOTAL spend on THIS (parent) session's
   *  stream. Goes through emitEvent so wire()'s existing listener persists it to
   *  the parent's record and forwards it to the renderer — no second
   *  persistence path, no new IPC channel. */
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

  /** Effective system prompt: the assembled one or the harness's own. */
  private get systemText(): string { return this.opts.systemPrompt ?? this.opts.harness.systemPrompt; }

  /** Chars/4 estimate of everything the model currently holds — system prompt,
   *  the attached tool schemas, and the whole history. ONLY a fallback for when
   *  the provider reports no usage; a measured prompt-token count is always
   *  preferred.
   *
   *  Fix (2026-09-16): the tool schemas were missing. They ride EVERY request —
   *  the full CORE_TOOLS suite plus whatever MCP tools are attached — and this
   *  class already prices them elsewhere (syncMcpTools budgets servers with the
   *  same estimator), so leaving them out was an omission, not a simplification.
   *  It mattered in the two places this estimate is the ANSWER rather than a
   *  budget: the turn-complete fallback for a provider that reports no prompt
   *  tokens (small local servers — the smallest windows, where being optimistic
   *  hurts most), and the occupancy left after a /clear, which is the system
   *  prompt and the tool schemas and nothing else. */
  private requestFixedCost(): number {
    return this.activeSizingTools
      ? requestFixedTokens(this.systemText, this.activeSizingTools)
      : Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN)
        + (this.profile.supportsTools ? estimateToolSchemaTokens([...this.toolByName.values()]) : 0);
  }

  private requestSizingIdentity(): string {
    // WHY: names alone cannot fence a changed schema or prompt. Never mix an old
    // provider's measured input with a new model's (or newly configured tools').
    return JSON.stringify([this.binding.providerId, this.binding.modelId, this.continuationBinding,
      this.systemText, this.profile.maxToolPresentation, this.profile.supportsVision,
      this.activeSizingTools ? Object.entries(this.activeSizingTools).map(([name, t]) =>
        [name, t.description, (t.inputSchema as { jsonSchema?: unknown })?.jsonSchema ?? t.inputSchema])
        : this.profile.supportsTools && [...this.toolByName.values()].map(t =>
          [t.name, t.description, t.rawInputSchema ?? null, String(t.inputSchema)]),
    ]);
  }

  private estimateContextTokens(): number {
    return this.requestFixedCost() + messagesTokens(this.history);
  }

  /** Re-base `_contextUsedTokens` after a HISTORY-ONLY rewrite (compaction,
   *  /clear) and return the new figure. `estimateBefore` must be
   *  estimateContextTokens() read BEFORE the rewrite.
   *
   *  WHY this exists: the occupancy figure is otherwise only ever written by a
   *  completed step, so a rewrite that runs outside a turn — the /compact button
   *  and /clear both do — left the last measured reading standing. The status bar
   *  then showed the PRE-compaction window until the user happened to send
   *  another message; after /clear, where real occupancy drops to roughly the
   *  system prompt, it could sit at "3% remaining" indefinitely (Destin,
   *  2026-09-16).
   *
   *  WHY a subtraction and not a fresh estimate: the standing reading is a REAL
   *  prompt-token count from the provider, while estimateContextTokens() is
   *  chars/4 and wrong by a content-dependent factor (code and JSON tokenize
   *  far denser than prose). Re-estimating the WHOLE window would throw the
   *  measurement away and make the chip jump by that factor even when nothing
   *  much was removed. The one quantity we genuinely cannot measure is how much
   *  this rewrite took out, so estimate only THAT and subtract it: the fixed
   *  costs (system prompt, tool schemas) sit in both estimates and cancel, and
   *  the factor applies to the delta alone. The next completed turn overwrites
   *  the whole figure with a fresh measurement regardless.
   *
   *  Falls back to the plain estimate when nothing has been measured yet — the
   *  same fallback the emit site and the accessor already use for a
   *  usage-silent provider. */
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
    // WHY this returns WITHOUT writing the field (review finding, 2026-09-16):
    // `_contextUsedTokens` means "a measured prompt-token count", and its only
    // other writer is guarded on `lastInputTokens > 0`. A usage-silent provider
    // — the local servers this estimate exists for — never sets it, so latching
    // an estimate here would make it permanent AND monotonically shrinking (this
    // method can only subtract). `planCompaction` reads it through the turn loop
    // and only re-estimates when handed 0, so a frozen sub-trigger number would
    // stop compaction firing for the rest of the session. The accessor already
    // falls back to this same estimate, so leaving the field null costs nothing.
    if (measured === null || estimateBefore === null) return projected;
    // The pure preview applied the same clamped measured delta that this
    // mutation uses; persisted and live events must report one reading.
    this._contextUsedTokens = projected;
    return projected;
  }

  /** The reading `reprojectContextUsed` measures a rewrite against, or null when
   *  there is no measurement to re-base — in which case the walk is skipped
   *  entirely. That is the common case on a small local window, which prunes on
   *  nearly every step, so this is also where the cost of the walk is avoided. */
  private rewriteBaseline(): number | null {
    return this._contextUsedTokens === null ? null : this.estimateContextTokens();
  }

  /** The summary call's own usage, priced the way a turn's is. Money is priced
   *  HERE, in main, at the model that ran the request — the renderer sums
   *  dollars and never multiplies tokens by a rate itself (rule
   *  status-bar-relevance → "Cost is checked against the provider"). Without
   *  this the compact-summary event shipped raw tokens that no total could
   *  legitimately price, which is why the summarize call's spend was invisible. */
  private priceSummaryUsage(u: StepUsage): StepUsage & { costUsd: number | null; free: boolean } {
    return {
      ...u,
      // Identical shape to the turn-complete emit: `free` WINS over any rate
      // card, so a local engine whose model id happens to carry a published
      // rate never ships a bill for a request that cost nothing to run.
      costUsd: this.opts.free ? null : costForUsage(u, this.opts.pricing),
      free: this.opts.free ?? false,
    };
  }

  /** Prepare a summary event without announcing a rewrite that is not durable.
   *  A host callback resolves only after the referenced tail and record append;
   *  standalone harness tests keep the original in-memory path. */
  private async commitSummaryCandidate(data: DataOf<'compact-summary'>, cut: number,
                                       sourceRevision: number): Promise<EventOf<'compact-summary'> | null> {
    const event: EventOf<'compact-summary'> = { type: 'compact-summary', sessionId: this.opts.sessionId,
      uuid: randomUUID(), timestamp: Date.now(), data };
    if (!this.opts.commitCompaction) return event;
    if (this.abort?.signal.aborted || this.capture.revision !== sourceRevision) return null;
    const resumeFromEventUuid = this.firstEventForCut(cut);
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

  /** Returns the uuid it minted so a caller that ALSO changes history can record
   *  where that history came from (cache Stage 4). The public event shape is
   *  unchanged — this is a return value, not a new field. */
  // WHY generic: `data` must belong to `type`, so a wrong field is a compile error (M5).
  private emitEvent<T extends TranscriptEventType>(type: T, data: DataOf<T>): string {
    // WHY: two measured requests can finish in the same millisecond. Stamp
    // progress strictly forward so a delayed attach cannot overwrite the newer
    // reading; leave all other transcript timestamps on their usual clock.
    // WHY the cast: TS cannot narrow generic `data` from generic `type`; safe, call sites tie them.
    const progress = type === 'assistant-thinking' ? (data as DataOf<'assistant-thinking'>).usageProgress : undefined;
    const timestamp = progress
      ? (this.lastUsageProgressTimestamp = Math.max(Date.now(), this.lastUsageProgressTimestamp + 1))
      : Date.now();
    if (type === 'turn-complete' || type === 'user-interrupt' || type === 'session-error') {
      this.lastUsageProgressTimestamp = Math.max(this.lastUsageProgressTimestamp, timestamp);
    }
    // WHY the cast: TS cannot prove a generic type/data pair is one union member.
    const event = { type, sessionId: this.opts.sessionId, uuid: randomUUID(), timestamp, data } as EventOf<T>;
    // WHY the accessor holds the exact event: late attach needs its timestamp and
    // uuid as well as the payload, and must never replay a finished turn's state.
    if (progress) this._currentUsageProgress = event;
    if (type === 'turn-complete' || type === 'user-interrupt' || type === 'session-error') this._currentUsageProgress = null;
    this.emit('transcript-event', event);
    return event.uuid;
  }

  /**
   * Take down the "Preparing…" cards for calls the model announced and then
   * never actually made (a malformed or truncated call). `pendingPreparing` is
   * already the orphans-only set — a call that COMPLETED keeps its preparing
   * entry, because the card transitions in place under the same id, so the
   * filter that builds this list drops those.
   *
   * ROADMAP L241: both step-level withdrawal sites route through here rather
   * than repeating the emit. They were one shape written once, and the second
   * one was simply missing — the empty-step retry withdrew its orphans while a
   * step that ALSO contained a real tool call did not, leaving a card spinning
   * next to live ones until the turn ended. A shared method is what stops the
   * next path from missing it too.
   *
   * No-op in the common case (the list is empty). Not needed where the TURN is
   * ending — endTurn reaps everything still standing.
   */
  private withdrawOrphanedPreparing(orphans: StepResult['pendingPreparing']): void {
    for (const prep of orphans) {
      this.emitEvent('assistant-thinking', {
        toolPreparing: { toolCallId: prep.toolCallId, toolName: prep.toolName, chars: prep.chars, cleared: true },
      });
    }
  }

  /** Project guidance is history, never a system-prompt edit (KV-cache prefix).
   * Selection, fit and retained-context dedupe are shared with the pre-write
   * barrier in rule-delivery.ts; Bash/Task/Skill/web have no file subjects. */
  private pendingPathTriggers(calls: ToolCall[]): PathTrigger[] {
    return pendingRules(calls, this.opts.triggers, this.toolByName,
      this.profile.injectionBudgetTokens, NON_PATH_SUBJECT_TOOLS,
      this.injectedTriggerIds, this.retainedTriggerMessages);
  }

  private appendPathTriggers(triggers: readonly PathTrigger[], bounded = false): void {
    deliverRules(triggers, this.profile.injectionBudgetTokens, bounded,
      this.injectedTriggerIds, this.retainedTriggerMessages, content => {
        this.historyOrigins.push(null);
        this.history.push(markAppGenerated({ role: 'user', content }));
        this.capture.mutated();
      });
  }

  private injectPathTriggers(calls: ToolCall[]): void {
    this.appendPathTriggers(this.pendingPathTriggers(calls));
  }

  /** Add or remove the Skill tool to match the CURRENT profile (M3 item 1).
   *  Skill is the one conditional tool: its description lists every offered
   *  skill's id and one-liner, and that rides the schema on every turn, so a
   *  small window cannot afford it. Those sessions still reach skills through
   *  the user-invoked /skill-name path.
   *
   *  Run per buildAiTools rather than once in the constructor because
   *  setBinding() re-resolves the profile on a model swap: a tool attached under
   *  a 128k model must come back OFF when the user switches to an 8k one, and
   *  back on when they switch back. The has()/delete() pair makes both
   *  directions idempotent, so the filesystem scan happens once per attachment,
   *  not once per turn.
   */
  /** The skills this session may be told about: the catalog, narrowed by the
   *  preset's own allowlist.
   *
   *  Split out of syncSkillTool (2026-09-10) so the session-context panel lists
   *  the SAME set the model is offered. Deriving it a second time in the host
   *  would drift the moment a preset changed its allowlist, and the panel exists
   *  precisely to be trusted about what the assistant was given. */
  private scopedSkillCatalog(): SkillCatalog {
    const catalog = this.opts.skillCatalog ?? createSkillCatalog();
    const allow = this.opts.harness.skills;
    // Per-preset allowlist (the manifest's `skills` field, dead until now):
    // Assistant may offer fewer skills than Coder. load() stays unscoped — an
    // allowlist decides what the model is TOLD about, and a request for anything
    // outside it can't arrive because it was never advertised.
    return allow
      ? { list: () => catalog.list().filter((s) => allow.includes(s.id)), load: (id) => catalog.load(id), scopeOf: catalog.scopeOf ? (id) => catalog.scopeOf?.(id) : undefined }
      : catalog;
  }

  /** What this session actually has, for the "What the assistant was given"
   *  panel. Bodies are deliberately NOT included: 47 skills are 619 KB on this
   *  machine (measured 2026-09-10), which is not something to push into every
   *  session's state and down a phone's WebSocket. The panel fetches one file's
   *  text when the user opens that row.
   *
   *  Calls buildAiTools() for its SIDE EFFECTS — it is the one method that syncs
   *  the conditional tools (Skill, Task, MCP) and recomputes droppedMcpServers,
   *  and reading either without it would report the pre-sync state on a session
   *  that has not taken a turn yet. It is the same call every turn makes, and the
   *  syncs are idempotent. */
  contextInventory(): { toolNames: string[]; droppedMcpServers: string[]; skills: Array<{ id: string; description: string; scope?: 'global' | 'project' }>; skillsOffered: boolean; promptParts: Array<{ id: string; label: string; text: string }>; systemPrompt: string; presetName: string; injectionBudgetTokens: number } {
    this.buildAiTools();
    return {
      promptParts: this.opts.promptParts ?? [],
      systemPrompt: this.systemText,
      presetName: this.opts.harness.name,
      injectionBudgetTokens: this.profile.injectionBudgetTokens,
      toolNames: [...this.toolByName.keys()],
      droppedMcpServers: [...this._droppedMcpServers],
      skills: ((c) => c.list().map((sk) => ({ ...sk, scope: c.scopeOf?.(sk.id) })))(this.scopedSkillCatalog()), // scope: the panel's Global/Project tabs sort on it (#251)
      // The whole point of the panel on a small model: below the catalog
      // threshold the Skill tool is never attached, so the model is never told a
      // single skill exists. The user can still run one with /name — which is
      // why this is reported rather than the list simply being emptied.
      skillsOffered: this.profile.exposeSkillCatalog && this.profile.supportsTools,
    };
  }

  /** Load one skill's full text — the panel's on-demand fetch (2026-09-10).
   *  Scoped exactly like the model's own access, so the panel can never show a
   *  skill this session was not offered. */
  loadSkillBody(id: string): { text: string; file: string } {
    const loaded = this.scopedSkillCatalog().load(id);
    return { text: loaded.body, file: loaded.file };
  }

  private syncSkillTool(): void {
    const wanted = this.profile.exposeSkillCatalog;
    if (!wanted) { this.toolByName.delete('Skill'); return; }
    if (this.toolByName.has('Skill')) return;

    const scoped = this.scopedSkillCatalog();

    // No offerable skills → no tool. A catalog that lists nothing still reads as
    // "you may load a skill", which invites the model to invent an id and burn a
    // step discovering it doesn't exist.
    if (scoped.list().length === 0) return;
    // Same budget the /name route uses, so one skill is one size however it was reached.
    this.toolByName.set('Skill', createSkillTool(scoped, this.profile.injectionBudgetTokens * 4));
  }

  /** Add or remove the Task tool — and, since Task 14, ModelSearch alongside
   *  it — to match the CURRENT profile + session kind.
   *
   *  Two independent gates, BOTH required:
   *   - profile.canDelegate: a weak/unverified orchestrator serial-collapses
   *     delegated work instead of actually parallelizing it — see
   *     capability-profile.ts's own WHY comment on the field.
   *   - !opts.isSpecialistChild: belt-and-suspenders against depth-2
   *     delegation (see isSpecialistChild's own comment on HarnessSessionOpts).
   *
   *  ModelSearch rides the IDENTICAL gate and never attaches alone: it exists
   *  to name a specific model for a Task delegation, so a session that
   *  cannot delegate has nothing for it to do.
   *
   *  Run per buildAiTools (not once in the constructor), same reason
   *  syncSkillTool is: setBinding() re-resolves the profile on a model swap,
   *  so Task must come back OFF when a session swaps down to a weak local
   *  model and back ON when it swaps back up. The has()/delete() pair keeps
   *  both directions idempotent.
   */
  private syncTaskTool(): void {
    const wanted = this.profile.canDelegate && !this.opts.isSpecialistChild;
    if (!wanted) { this.toolByName.delete('Task'); this.toolByName.delete('ModelSearch'); return; }
    // Task 4: Task is rebuilt UNCONDITIONALLY every turn (no
    // has()-guard, unlike ModelSearch below) — it has to be, since the
    // in-memory specialist catalog can change between turns (a file dropped
    // into a specialists folder) and this is the one place that shows up in
    // what the model reads. An UNCHANGED roster produces an identical
    // description string, so this costs nothing extra in the prompt cache;
    // a changed one produces a new one, with no version counter anywhere
    // that could drift out of sync with reality.
    //
    // WHY this comment was rewritten: the description string IS frozen for
    // the turn (buildAiTools only runs at the start of a turn), but the
    // roster it describes is NOT. `roster.resolve()`/`roster.list()`
    // (catalog.ts) read the catalog's in-memory state at CALL time, not at
    // buildAiTools time — and that state can change mid-turn: the renderer
    // calls `specialists:list`, which calls `specialistCatalog.reload()`,
    // on every hire-card mount and every Settings open, and the catalog
    // instance is shared across the host, the IPC handler, and the WS case.
    // So a model can read a description listing specialist X, then have its
    // `Task` call for X resolve against a roster where X was just removed.
    // This is safe, not merely tidy: an id that vanished from the live
    // roster falls back to `roster.resolve()` returning undefined, which
    // `task.ts` refuses outright ("Unknown specialist...") before doing
    // anything else — it never reaches a stale permission grant, because the
    // permission subject for an unresolved Task call is a bare path that
    // cannot match any remembered Task rule (see harness-session.ts's own
    // comment on Task's subject, above). Nothing here should be read as "the
    // roster is stable for the turn" — it isn't.
    this.toolByName.set('Task', createTaskTool(this.opts.specialistRoster ?? BUILTIN_ROSTER, this.opts.cwd));
    if (!this.toolByName.has('ModelSearch')) this.toolByName.set('ModelSearch', ModelSearchTool);
  }

  /** Attach WHOLE servers in registry order; the first over-budget server ends
   *  the walk, so the user controls the kept prefix by ordering the registry.
   *  Partial servers let the model plan against a capability it cannot finish.
   *  WHY budget + array identity: ordinary turns must not rebuild schemas and
   *  closures. Model switches may change the budget; startup attachment supplies
   *  a new array before any turn is admitted. Re-sync removes only its own tools.
   *  Guards: mcp-gating.test.ts (whole-server prefix, re-gating and dirty check). */
  private syncMcpTools(): void {
    const rawServers = this.opts.mcpServers;
    const budget = this.profile.mcpToolBudgetTokens;
    // Nothing this method reads has changed since the last sync — skip the
    // teardown/rebuild entirely. `rawServers` (not `servers` below) is the
    // comparison target: defaulting to `[]` here would allocate a NEW empty
    // array on every undefined-mcpServers call, which would never compare
    // equal to itself and defeat the whole point of the check.
    if (this.mcpSyncedFor && this.mcpSyncedFor.budget === budget && this.mcpSyncedFor.servers === rawServers) return;
    this.mcpSyncedFor = { budget, servers: rawServers };

    for (const name of this.mcpToolNames) this.toolByName.delete(name);
    this.mcpToolNames.clear();
    const servers = rawServers ?? [];
    this._droppedMcpServers = [];
    let spent = 0;
    for (let i = 0; i < servers.length; i++) {
      const server = servers[i];
      const tools = mcpToolsFor(server);
      const cost = estimateToolSchemaTokens(tools);
      if (spent + cost > this.profile.mcpToolBudgetTokens) {
        // Everything from HERE ON is dropped (see header) — not just this one
        // server — so the recorded list must cover the whole remaining tail,
        // or the UI would under-report what the user actually lost.
        this._droppedMcpServers = servers.slice(i).map((s) => s.id);
        // Fix (Finding 5): droppedMcpServers has had zero non-test consumers
        // since it was written — a UI reading it is still a later task, but
        // until one exists this is the ONLY place a dropped-for-budget server
        // is observable at all. One line naming the whole dropped tail.
        log('WARN', 'HarnessSession', 'MCP server(s) dropped from this session — over the tool budget', {
          sessionId: this.opts.sessionId, droppedServerIds: this._droppedMcpServers, mcpToolBudgetTokens: this.profile.mcpToolBudgetTokens,
        });
        break;
      }
      spent += cost;
      for (const t of tools) { this.toolByName.set(t.name, t); this.mcpToolNames.add(t.name); }
    }
  }

  /** NativeTool → ai `tool({description, inputSchema})` WITHOUT execute, keyed by
   *  name. No execute => the SDK emits 'tool-call' parts and finishes with
   *  'tool-calls' WITHOUT looping (verified ai@7 contract) — WE own the loop. */
  private buildAiTools(): Record<string, any> {
    // Plain-chat model (profile.supportsTools === false): attach NO tools so the
    // SDK never sends a tool schema. WHY: a small local model the registry marks
    // tool-less would otherwise emit malformed tool-calls we can't honor. Also
    // clear any stale drop list from a PRIOR (tool-capable) binding — "no tools
    // at all" is a different reason than "dropped for budget", and leaving the
    // old list around would misreport why MCP servers are unavailable.
    if (!this.profile.supportsTools) { this._droppedMcpServers = []; this.activeSizingTools = {}; return {}; }
    this.syncSkillTool();
    this.syncTaskTool();
    syncBrowserTools(this.toolByName, !!this.opts.toolServices?.browser && !this.opts.isSpecialistChild && this.profile.maxToolPresentation !== 'simplified');
    // Media (card 267): same three gates as the Browser; the runner asks the person itself.
    syncMediaTools(this.toolByName, !!this.opts.toolServices?.media && !this.opts.isSpecialistChild && this.profile.maxToolPresentation !== 'simplified');
    this.syncMcpTools();
    // Simplified presentation: small local models get each tool's
    // compact shortDescription (falling back to the full description when a tool
    // defines none) so the schema stays small enough for a weak model to follow.
    // The tool SET is identical either way — we only shrink the wording.
    const simplified = this.profile.maxToolPresentation === 'simplified';
    const out: Record<string, any> = {};
    for (const t of this.toolByName.values()) {
      // MCP tools carry the server's own JSON Schema; everything else is zod.
      const schema = t.rawInputSchema ? ai().jsonSchema(t.rawInputSchema as any) : ai().zodSchema(t.inputSchema);
      // descriptionFor lets a tool vary its wording by capability (Read + vision).
      // Simplified presentation still wins for small local models — shortDescription
      // stays the schema-size escape hatch.
      const full = t.descriptionFor?.({ supportsVision: this.profile.supportsVision }) ?? t.description;
      // Fix (2026-08-11 review): the simplified branch used to drop straight to the
      // static shortDescription, discarding the vision-aware wording above. That
      // silently reopened the Roo Code #10440 gap for exactly the tier — small
      // local models — simplified presentation targets: a vision model never told
      // Read handles images never tries. shortDescriptionFor mirrors descriptionFor
      // at short-text length; only falls through to the static text/full when a
      // tool doesn't define one (or the model has no vision).
      const shortDesc = t.shortDescriptionFor?.({ supportsVision: this.profile.supportsVision }) ?? t.shortDescription ?? full;
      out[t.name] = ai().tool({ description: simplified ? shortDesc : full, inputSchema: schema });
    }
    this.activeSizingTools = out;
    return out;
  }

  /** Assistant history message: text part (if any) + one tool-call part per call.
   *  Shape pinned by the ai@7 contract test (input is the PARSED object). */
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

  /** Tool-result history part. The `output: { type:'text', value }` shape is
   *  pinned — `result`/other field names throw AI_InvalidPromptError.
   *  `images` defaults to `[]` so every existing caller (including the interrupt
   *  back-fill, which passes only `text`) keeps emitting the byte-identical
   *  text-only shape. When images ARE present, the output becomes ai@7's
   *  'content' shape — @ai-sdk/anthropic maps it to native tool_result image
   *  blocks; every other wire is rewritten by adaptForWire (wire-adapter.ts). */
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
          // Fix 3 (2026-08-11 review): filename rides through onto the file
          // part. wire-adapter.ts labels every image `f.filename ?? toolName`
          // — precisely so a multi-image result doesn't produce N identical
          // placeholders naming only the tool. Without this every image was
          // labelled "Read" regardless of which file it was.
          ...images.map((i) => ({ type: 'file', mediaType: i.mediaType, data: { type: 'data', data: i.data }, ...(i.filename ? { filename: i.filename } : {}) })),
        ],
      },
    };
  }

  /** Oldest-first truncation to fit the context window. Always keeps the
   *  newest user message; chars/4 is a deliberate estimate, not a tokenizer.
   *  Runs ONLY on the legacy reopen path (legacyReopenFit, after a failed
   *  summary) — ordinary requests send the accepted history untrimmed.
   *  WHY this matters for shownImages: this trims the OUTGOING REQUEST only —
   *  `this.history` itself is untouched — so an image can drop out of what the
   *  model actually sees while the dedupe cache still vouches for it — so the
   *  fitted window is reconciled against that cache before it is returned
   *  (reconcileShownImages; the shownImages field comment has the history). */
  private fitToContext(messages: ModelMessage[]): ModelMessage[] {
    // The emergency floor. Since 2026-09-10 (cache follow-ups item 2) the
    // compaction trigger is derived from THIS budget and sits below it, so in
    // steady state compaction has already made the history fit and this trims
    // nothing — which is what keeps the local KV prefix (and every provider's
    // cache) still from step to step. It still guards a single oversized
    // message, a chars/4 misestimate, and the first step of a resumed session.
    const budgetTokens = this.budget().trimBudget;
    // Degenerate case: a tiny contextLength (a real Plan B possibility — a small
    // local model with, say, a 2k window) can make budgetTokens very small.
    // The `kept.length > 0` gate below means we ALWAYS keep the newest message
    // regardless of budget, so history collapses to that single message rather
    // than erroring. That's intentional — one turn through a tiny model beats a
    // hard failure — so no clamp is applied here.
    const total0 = Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN);
    let total = total0;
    const kept: ModelMessage[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const size = messageTokens(messages[i]);   // binary-aware — see message-size.ts
      if (kept.length > 0 && total + size > budgetTokens) break;
      kept.unshift(messages[i]);
      total += size;
    }
    // Pair-aware front trim: oldest-first truncation can cut BETWEEN an
    // assistant(tool-call) and its paired tool result, leaving the window
    // starting on an orphaned role:'tool' message OR an assistant tool-call
    // whose result got dropped — both are unpaired tool_calls that provider
    // APIs 400 on. Drop leading messages until the window starts on a user or
    // plain-text-assistant message. (An assistant tool-call and its adjacent
    // tool result are dropped together as a pair.)
    while (kept.length > 0) {
      const first = kept[0];
      const isOrphanToolResult = first.role === 'tool';
      const isToolCallOpener = first.role === 'assistant' && Array.isArray(first.content)
        && first.content.some((p: any) => p && p.type === 'tool-call');
      if (isOrphanToolResult || isToolCallOpener) { kept.shift(); continue; }
      break;
    }
    // The two rules above are individually right and together could return NOTHING:
    // the size loop always keeps the newest message even when it alone blows the
    // budget ("history collapses to that single message rather than erroring"),
    // but if that survivor is a tool result, the pair-aware trim then drops it as
    // an orphan — and the driver sends an empty prompt, which providers reject
    // with "Invalid prompt: messages must not be empty".
    //
    // Found 2026-07-26 dogfooding: asking a local model to read ROADMAP.md
    // returned a 100 KB tool result (read.ts raises its own cap to 100_000 chars)
    // that exceeded the window on its own, and the turn died. Latent on master,
    // not introduced by Plan C — Plan C just made big local reads routine.
    const fitted = kept.length === 0 ? this.salvageOversizedTail(messages, budgetTokens, total0) : kept;
    this.reconcileShownImages(fitted);
    return fitted;
  }

  /** Forget every delivered image whose carrying tool result is NOT in the
   *  window about to be sent. Matters only on the legacy reopen path, the one
   *  place fitToContext still trims (legacyReopenFit); elsewhere the whole
   *  history is sent and nothing drops out. WHY: fitToContext trims the outgoing request only,
   *  so on a small window an image can scroll out of the model's view while the
   *  dedupe cache still answers a re-Read with "already visible earlier" — a
   *  false claim that also withholds the picture. Only calls that are gone are
   *  dropped, so dedupe keeps working for everything still in view. */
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

  /** Last resort for fitToContext: the newest exchange doesn't fit even alone.
   *
   *  Rather than dropping the tool result (which leaves the model staring at its
   *  own unanswered request — it just re-runs the same call until the doom-loop
   *  guard trips) we keep the PAIR intact and shrink the result's text to the
   *  budget. Truncating tool output to fit is exactly what compaction's
   *  pruneToolOutputs does, so this is the established shape, not a new idea.
   *
   *  Returns [user?, assistant(tool-call), tool(truncated)] — a valid window that
   *  preserves the pairing invariant the front trim exists to protect. */
  private salvageOversizedTail(messages: ModelMessage[], budgetTokens: number, systemTokens: number): ModelMessage[] {
    const toolIdx = messages.map((m) => m.role).lastIndexOf('tool');
    // No tool message means the oversized survivor was a plain user/assistant
    // message, which the front trim never drops — keep the newest and move on.
    if (toolIdx < 0) return messages.slice(-1);

    const call = messages[toolIdx - 1];
    const hasCall = !!call && call.role === 'assistant';
    // The user turn that started this exchange, when there is one — it is what
    // tells the model WHY the tool ran, and it is small.
    let userIdx = -1;
    for (let i = (hasCall ? toolIdx - 2 : toolIdx - 1); i >= 0; i--) {
      if (messages[i].role === 'user') { userIdx = i; break; }
    }
    const head: ModelMessage[] = [];
    if (userIdx >= 0) head.push(messages[userIdx]);
    if (hasCall) head.push(call);

    // Whatever budget is left after the system prompt and the head goes to the
    // tool output. Floored at a usable amount so a hostile budget still yields a
    // readable fragment rather than an empty string.
    const usedTokens = systemTokens + head.reduce((n, m) => n + messageTokens(m), 0);   // binary-aware
    const availableChars = Math.max(2_000, (budgetTokens - usedTokens) * APPROX_CHARS_PER_TOKEN);
    return [...head, truncateToolMessage(messages[toolIdx], availableChars)];
  }

  // Below this many tokens a span isn't worth a model round-trip to summarize
  // (spends a call to save almost nothing). Also the thrash floor — see I3 note
  // in maybeCompact.
  private static readonly MIN_SUMMARIZE_SPAN_TOKENS = 500;

  /** Cache follow-ups item 8 (2026-09-10): set whenever THIS session moves the
   *  prompt prefix on purpose — a prune commit, a summary (auto or manual), a
   *  real model swap — and consumed by the next request, which reports it on
   *  its turn's usage as `expectedRebuild`. A flag, not a classifier: the
   *  harness knows every time it moves the prefix, so anything with low cache
   *  reads and no flag is a regression in one of the cache fixes. Appends
   *  (rules, notices, new turns) never set it — they extend the prefix, they
   *  do not move it. /clear sets it (a full miss by definition). A RESUME
   *  (seedHistory) deliberately does not: the provider's entry may still be
   *  warm across a reopen (1h Anthropic TTL, the OpenRouter pin), so a resumed
   *  session's first reading is genuinely ambiguous rather than expected. */
  private prefixMoved = false;

  /** Compaction thresholds scaled to the model window. Big models protect ~40k
   *  and only prune when it saves ≥20k; tiny local windows scale those down so
   *  the trigger/prune/protect bands are actually REACHABLE in an 8k (or smaller)
   *  window — otherwise a small model would never compact until it 400'd.
   *  CAVEAT (very small windows, ctx ~4–8k): fitToContext's own budget
   *  (ctx − maxTokens − 1024) can land at or below protectedTokens here, so a
   *  freshly-written summary may be largely re-truncated by fitToContext anyway.
   *  Accepted — one degraded turn beats a hard 400 — but documented so it isn't
   *  mistaken for a bug. */
  private compactionConfig(): CompactionConfig {
    const ctx = this.opts.contextLength ?? this.profile.assumedContextWindow;
    const big = ctx >= 100_000;
    return { contextLength: ctx, triggerTokens: this.budget().triggerTokens, protectedTokens: big ? 40_000 : Math.floor(ctx * 0.4), minPruneSavings: big ? 20_000 : Math.floor(ctx * 0.1), pruneToChars: 2000 };
  }

  /** The one window budget (compaction.ts `contextBudget`): reply reserve,
   *  trim floor and compaction trigger all come from here, so the trigger can
   *  never sit above the floor again. */
  private budget() {
    // WHY assumedWindow: an unknown window budgets with the profile's assumption (250k cloud, 32k on
    // this computer), never a flat 32k that summarised cloud chats far too early.
    return contextBudget({ contextLength: this.opts.contextLength ?? null, assumedWindow: this.profile.assumedContextWindow,
      maxTokens: this.maxOutputTokens });
  }

  /** Automatic selection retires complete groups into one summary. A failed
   * candidate leaves accepted history intact and fences this exact revision. */
  private async maybeCompact(model: LanguageModel, aiTools: Record<string, any>, force = false): Promise<boolean> {
    // Neither the summariser nor the kept tail may carry an over-limit picture (2026-10-07); after a switch, shrink first (setBinding, f3).
    if (this.imagesRefitPending) { this.imagesRefitPending = false; await this.fitImagesToLimits(); } else this.enforceImageLimits();
    const { plan } = this.planNow();
    if (!force && plan.status === 'fits') return false;
    if (this.failedCompactionRevision === this.capture.revision) return false;
    // Routine compaction summarizes; legacy prune transforms remain available
    // for decoding already-published accepted-history snapshots.
    // Select before touching history. Token sizing and call/result groups,
    // rather than the number of user-role messages, determine the safe tail.
    const cut = force ? selectCompactionCut(this.history, Math.max(1, Math.floor(plan.tail / 2))) : this.compactionCut();
    if (cut <= 0) { this.failedCompactionRevision = this.capture.revision; return false; }
    const span = this.history.slice(0, cut);
    // Avoid repeatedly paying to summarize a trivial retired prefix when the
    // newest indivisible group alone exceeds the allowance.
    if (estimateTokens(span) < HarnessSession.MIN_SUMMARIZE_SPAN_TOKENS && !force) {
      this.failedCompactionRevision = this.capture.revision;
      return false;
    }
    // The kept tail remains byte-identical; only the retired summary copy may
    // differ (provenance labels for app-generated user-role messages).
    const keep = this.history.slice(cut);
    const sourceRevision = this.capture.revision;
    let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
    this.summaryInputCannotFit = false;
    generated = await this.summaryWithRetry(model, span, aiTools);
    const summary = summaryOrStandIn(generated.text, s => this.compactionCandidateFits(s, keep), span, (force || plan.replyCap <= 0) && !generated.threw && !this.interrupted && this.abort?.signal.aborted !== true);   // force = the engine itself refused the request
    if (!summary.trim() || !this.compactionCandidateFits(summary, keep)) {
      this.failedCompactionRevision = this.capture.revision;
      return false;
    }
    // WHY: the host may hold this promise at the transcript append. Until it
    // resolves, neither the working history nor the marker may say "compacted".
    const replacement = [markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${summary}` } as ModelMessage), ...keep];
    const estimateBefore = this.rewriteBaseline();
    const contextUsedBefore = this._contextUsedTokens;
    // WHY: claim every billed summary request so far (retries and earlier failed summaries too), not just this one.
    const summaryUsage = this.takeSummaryUsage();
    const committed = await this.commitSummaryCandidate({
      summary, autoCompaction: true, retainedFromUuid: this.retainedTurnStart(cut),
      contextUsedAfter: this.previewReprojectedContext(estimateBefore, replacement),
      ...(contextUsedBefore === null ? {} : { contextUsedBefore }),
      ...(summaryUsage ? { usage: this.priceSummaryUsage(summaryUsage) } : {}),
    }, cut, sourceRevision);
    if (!committed) { this.restoreSummaryUsage(summaryUsage); this.failedCompactionRevision = this.capture.revision; return false; }
    // Every bail-out above returns before the first history mutation.
    // WHY servedSkills too: a skill body in the retired span is now only in
    // the summary, so the repeat guard must not call it "already loaded".
    this.servedReads.clear(); this.servedSkills.clear();
    // WHY the history swap happens BEFORE the emit (2026-09-16): the event now
    // carries the window's occupancy AFTER this rewrite, and that number cannot
    // be read off a history the rewrite has not landed in yet. emitEvent is
    // synchronous, so announcing first would hand every listener a figure for a
    // conversation that no longer exists. Nothing between the old positions read
    // `this.history`, so the move is otherwise inert.
    //
    // Fix 2 (2026-08-11): the summarized-away span can still contain a
    // delivered image. pruneToolOutputs collapses 'content' (image) outputs too,
    // but only ones OUTSIDE its own token-budget protected window — commitPrune
    // handles that case. An image can sit INSIDE that window (survive prune) yet
    // still fall in THIS summarize span (older than the turn-based last-2
    // cut) and get flattened into `summary` here. An un-cleared shownImages
    // would then keep vouching for an image no longer in history — the same
    // false "already visible" bug /clear had (Fix 1), reachable here
    // automatically at the trigger instead of only on an explicit /clear.
    this.shownImages.clear();
    this.history = replacement;
    this.reconcileTriggerVisibility();
    this.historyOrigins = [null, ...this.historyOrigins.slice(cut)];
    this.reprojectContextUsed(estimateBefore);
    // Existing frozen event (no new type). `summary` is the canonical field the
    // renderer reads (types.ts / App.tsx / useBuddyFeed.ts). `autoCompaction` tags
    // this as a SPONTANEOUS native compaction so the renderer surfaces the marker
    // even though the manual-/compact `compactionPending` flag was never set —
    // CC's own compact-summary events never carry it, so the manual path is
    // untouched. `usage` is the summary call's own bill (see generateSummary),
    // priced here so it can be totalled. The two context figures let the status
    // bar re-base its gauge and the marker say what was actually freed.
    this.emit('transcript-event', committed);
    const summaryUuid = committed.uuid;
    this.prefixMoved = true;   // the next request starts with the summary — a known full miss
    // The new leading message IS that event's summary text, so the uuid enters
    // BOTH lists: the transformation says how history was rewritten, while the
    // accepted list is what the store turns into content references. Without the
    // recordEvent the summary has no event to point at and gets persisted as a
    // bounded copy of its own text (architecture doc → Capture: recordEvent
    // covers "user-message, skill-invoked, tool-use, tool-result, compact-summary").
    this.historyOrigins[0] = [summaryUuid];
    this.capture.recordEvent(summaryUuid);
    this.capture.markSummary(summaryUuid, this.historyOrigins[1]?.[0]);
    this.failedCompactionRevision = null;
    this.legacyReopenFit = false;
    return true;
  }

  /** Cut a tool result to the room the next request has left (tool-result-room.ts). `gathered` is the
   *  results already collected for this step, which are not in history yet. */
  private capToolText(toolName: string, text: string, gathered: any[]): Promise<string> {
    const { plan, used } = this.planNow();
    const room = plan.trigger - used - (gathered.length ? messageTokens({ role: 'tool', content: gathered } as ModelMessage) : 0);
    return capResultAndSave(this.opts.sessionId, toolName, text, room, FIT_MORE_HINT[toolName]);
  }

  /** The budget plan for the history as it stands, and the tokens that history occupies. Shared by the
   *  automatic summary, the tool-result cut and the stand-in summary so all three judge one number. */
  private planNow() {
    const used = requestOccupancy({ history: this.history, identity: this.requestSizingIdentity(),
      revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    return { used, plan: planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens, estimatedInput: used }) };
  }

  /** WHY: summary requests are billed even when their answer is thrown away (junk, retried, or
   *  too big to fit). Their usage waits here until a summary is actually committed, and then
   *  rides that compact-summary event, the only place a summary's spend is reported. */
  private unreportedSummaryUsage: StepUsage | null = null;
  private addSummaryUsage(u: StepUsage | undefined): void {
    if (!u) return;
    const p = this.unreportedSummaryUsage;
    this.unreportedSummaryUsage = p ? {
      inputTokens: p.inputTokens + u.inputTokens, outputTokens: p.outputTokens + u.outputTokens,
      cacheReadTokens: p.cacheReadTokens + u.cacheReadTokens, cacheCreationTokens: p.cacheCreationTokens + u.cacheCreationTokens,
    } : { ...u };
  }
  private takeSummaryUsage(): StepUsage | undefined {
    const u = this.unreportedSummaryUsage; this.unreportedSummaryUsage = null; return u ?? undefined;
  }
  /** A commit that fell through must not lose the bill it claimed. */
  private restoreSummaryUsage(u: StepUsage | undefined): void { this.addSummaryUsage(u); }

  /** Ask for a summary; a junk answer (empty, tool-call markup, implausibly short — isJunkSummary) is
   *  asked for ONCE more with a plain-prose reminder. Returns '' when both are junk, so the caller
   *  keeps history untouched (fault 2). A thrown request counts as junk. */
  private async summaryWithRetry(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // WHY tokens x 4, not JSON length: the span's real size as the budget sees it. Opaque reasoning ciphertext
    // makes the JSON ~100k characters for a few hundred tokens, which would demand an impossibly long summary.
    const spanChars = messagesTokens(span) * APPROX_CHARS_PER_TOKEN;
    this.summaryInputCannotFit = false;   // per-request flag; a stale true from an earlier call must not skip this one
    // WHY `threw`: a request that FAILED (engine down, no network, timeout) may work in a minute, so
    // it must never be answered by dropping history — only a model that answered uselessly is.
    let threw = false;
    // WHY (plan §6; opencode compaction.ts NUDGE): a usable answer that skipped the template headings is asked for ONCE more
    // with the template named. The first answer is kept as the fallback: a model that cannot follow the template twice still
    // gets its (non-junk) prose used rather than losing the summary.
    let unstructured: { text: string; usage?: StepUsage; threw?: boolean } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.interrupted || this.abort?.signal.aborted || this.summaryInputCannotFit) break;   // retrying cannot help these
      let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
      try { generated = await this.generateSummary(model, span, aiTools, focus, attempt === 0 ? false : unstructured ? 'template' : 'prose'); threw = generated.threw === true; } catch { threw = true; }
      this.addSummaryUsage(generated.usage);   // WHY: bill is owed even if this answer is junk
      if (isJunkSummary(generated.text, spanChars)) continue;
      if (hasSummaryHeadings(generated.text) || attempt > 0) return generated;
      unstructured = generated;
    }
    if (unstructured) return unstructured;
    return { text: '', threw };
  }

  /** Adopt a pruned history and its bookkeeping consequences. */
  private commitPrune(pruned: ModelMessage[]): void {
    const before = this.history;
    // Prune can collapse an image 'content' output to text (compaction.ts)
    // outside its protected window — a THIRD path (besides /clear and
    // summarize) that discards a delivered image. Diff the image count across
    // the swap to catch it.
    const imagesBefore = countImageOutputs(before);
    this.history = pruned;
    this.historyOrigins = pruned.map((message, i) => message === before[i] ? this.historyOrigins[i] ?? null : null);
    // WHY the per-message identity check (fix pass, review finding 2):
    // pruneToolOutputs always returns a NEW array, so array identity says
    // nothing — but it returns each individual message it did not touch as the
    // SAME object (its documented identity contract, pinned by
    // tests/compaction.test.ts). Most compactions above the trigger prune
    // NOTHING (short tool outputs, or all of them inside the protected window);
    // tagging those as a transformation would bump the revision and invalidate a
    // published checkpoint for a history that never moved. Only a changed
    // message means "tool output no longer equals its event's text".
    if (pruned.some((m, i) => m !== before[i]) || pruned.length !== before.length) {
      this.reconcileTriggerVisibility();
      this.capture.markPruned(); this.prefixMoved = true;
    }
    if (countImageOutputs(pruned) < imagesBefore) this.shownImages.clear();
    // G-11: prune may have sliced an old Read result down to 2,000 chars (and
    // a summary discards it outright) — forget what was served so Read never
    // claims the model still has content it no longer does. Cleared on every
    // commit rather than diffed, because a text prune has no cheap
    // before/after signal the way images do; the cost of over-clearing is one
    // redundant re-read, the cost of under-clearing is a false notice.
    this.servedReads.clear(); this.servedSkills.clear();
  }

  /** The gate re-applied to history (size, then per-request count); true if it changed. */
  private enforceImageLimits(): boolean { return this.adoptImageRewrite(fitHistoryToImageLimitsSync(this.history, this.imageLimits)); }

  /** Collapse every image part over `limits` to the shared oversized note
   *  (the rewrite itself: image-history.ts → collapseOversizedImageParts).
   *  WHY in-memory only: the reader writes this exact shape on every rebuild,
   *  so reopen reproduces it without a new persisted event, and the accepted-
   *  history store describes it (`pruned.oversized`, `note`). shownImages is
   *  cleared like commitPrune does, so a later Read re-delivers — prepared. */
  private collapseOversizedImages(limits: ImageLimits): boolean { return this.adoptImageRewrite(collapseOversizedImageParts(this.history, limits)); }

  private imagesRefitPending = false;   // set by a model switch; see setBinding's WHY (card #66 f3)
  /** enforceImageLimits, but SHRINKING over-limit pictures first. WHY the checks after the await: a switch landing mid-shrink
   *  rewrites history (its strip drops private parts, rebuilds historyOrigins); adopting a result built from the OLD array
   *  would revive them and misalign origins. So: discard, fit once more against the newest limits, then the non-shrinking
   *  gate (never loops). A Stop discards and re-marks, so the next request shrinks rather than leaving the note. */
  private async fitImagesToLimits(again = true): Promise<boolean> {
    const from = this.history, length = from.length, signal = this.abort?.signal;
    const next = await fitHistoryToImageLimits(from, this.imageLimits, this.opts.toolServices?.images, signal);
    if (signal?.aborted) { this.imagesRefitPending = true; return false; }
    if (this.history === from && from.length === length) return this.adoptImageRewrite(next);
    this.imagesRefitPending = false;
    return again ? this.fitImagesToLimits(false) : this.enforceImageLimits();
  }

  /** Options the NEXT request should carry (set by a recovery, taken by the turn loop at the top of the next step). */
  private pendingStepOptions: StepOptions | undefined;

  /** A step stopped at the output limit with nothing runnable: queue what the recovery asks for
   *  (a note, or a no-thinking bigger-cap retry) and withdraw any cut-off tool card.
   *  Returns 'continue' when the loop should ask again, else the reason the turn ends with. */
  private async recoverTruncation(step: StepResult, state: ReturnType<typeof newRecoveryState>, model: LanguageModel): Promise<'continue' | 'max_tokens' | 'thinking_exhausted'> {
    // WHY carryableReasoning is the single source for "can the thinking be carried as text" (review F8): it is
    // route-aware (Claude, ChatGPT, Gemini and signed OpenRouter blocks never; a route that refused replayed thinking never).
    // Anything it will not return is treated as signed, so those routes take the thinking-off retry.
    const carry = carryableReasoning(step, this.thinkingRoute());
    const cut = truncationRecovery({ cutOffToolNames: step.pendingPreparing.map(p => p.toolName), maxTokens: this.maxOutputTokens,
      wroteText: !!step.text?.trim(), reasoningText: carry ?? '', reasoningSigned: (step.reasoningSigned ?? false) || carry === undefined }, state);
    if (cut.kind === 'stop') return cut.reason;
    if (cut.kind === 'retry-without-thinking') {
      // WHY no note: history is exactly what the failed request sent, and the retry differs only in its options.
      // WHY it may be refused (review F6): when less thinking would send the very same request and the cap cannot rise,
      // a second full-allowance attempt only repeats the failure; end with the plain "used up its allowance" message + Keep going.
      const retry = await this.thinkingRetryOptions(model);
      if (!retry) return 'thinking_exhausted';
      this.withdrawOrphanedPreparing(step.pendingPreparing);
      this.pendingStepOptions = retry;
      return 'continue';
    }
    this.withdrawOrphanedPreparing(step.pendingPreparing);
    // WHY the real model maximum (review F3): doubling a cap already at the model's own maximum is a 400.
    if (cut.kind === 'split-tool-call' && cut.boostCap) this.pendingStepOptions = { maxTokensOverride: boostedOutputCap(this.maxOutputTokens, 1, this.modelOutputMax()) };
    this.history.push(markAppGenerated({ role: 'user', content: cut.message })); this.historyOrigins.push(null); this.capture.mutated();
    return 'continue';
  }

  /** The model's own output maximum when known: the catalog's figure, else (own-key providers) the cap, which already is it. null = unknown. */
  private modelOutputMax(): number | null {
    const own = ['anthropic', 'openai', 'google'].includes(this.profile.providerType ?? '');
    return this.profile.modelMaxOutput ?? (own ? this.maxOutputTokens : null);
  }

  /** Options for a "think less, write more" retry, or null when nothing would differ from the request that just failed.
   *  cap = the cap this provider is sent at all (ChatGPT sign-in sends none, so nothing to raise there). */
  private async thinkingRetryOptions(model: LanguageModel): Promise<StepOptions | null> {
    const cap = this.opts.harness.limits?.maxTokens === undefined && this.profile.outputCap === undefined ? undefined : this.maxOutputTokens;
    const effort = await this.reasoningPolicy.retryEffort({ model, maxOutputTokens: cap });
    const opts = retryWithoutThinkingOptions(cap, this.modelOutputMax(), effort ?? null);
    const raisesCap = opts.maxTokensOverride !== undefined && opts.maxTokensOverride > this.maxOutputTokens;
    return effort === undefined && !raisesCap ? null : opts;
  }

  private adoptImageRewrite(next: ModelMessage[] | null): boolean {
    if (!next) return false;   // never swap the array for a no-op: untouched messages keep their identity
    this.history = next;
    // Not markPruned: this is a rewrite (mutated), not compaction's prune
    // transformation. historyOrigins needs no change — indices are unchanged.
    this.capture.mutated(); this.prefixMoved = true;
    this.shownImages.clear(); this.reconcileTriggerVisibility();
    return true;
  }

  // Live prefill progress from llama.cpp, forwarded onto the SAME
  // assistant-thinking notice the size-only estimate already drives — the UI
  // upgrades in place from "reading N tokens" to a real fraction + countdown.
  //
  // Throttled: llama-server reports roughly once per batch, but a small batch on
  // fast hardware can produce a burst, and every emit crosses IPC and re-renders
  // the indicator. One update per 400ms is well past the eye's ability to read a
  // changing number. The FINAL reading always goes through, so the bar cannot be
  // left stranded at 87%.
  private lastPrefillEmitAt = 0;
  /** Re-arm hook for the CURRENT step's stall watchdog, installed by
   *  runStreamOnce. Prefill progress is proof of life and must reset the clock —
   *  without this a slow-but-healthy prefill trips the watchdog, gets KILLED and
   *  RETRIED from scratch, which is what made progress appear to reset itself
   *  (Destin, 2026-07-26). */
  private rearmStallWatchdog: (() => void) | null = null;
  private rearmSummaryWatchdog: (() => void) | null = null;
  /** True once THIS turn has parked on a stall the user was told about.
   *  WHY it outlives the step: a manual Retry re-runs the step from the top,
   *  which lands back on the FIRST-BYTE clock (Clock 1). Without this flag a
   *  retry against a dead provider would sit for the full prefill budget and
   *  then kill the turn with Clock 1's "didn't begin responding" error — the
   *  exact ending this design exists to remove, arriving four minutes after the
   *  user asked for the opposite. Cleared at the start of every turn.
   *  Its one LIVE effect already, before any Retry button exists: inside a
   *  turn that has already parked once, a LATER step's own Clock-1 stall
   *  (e.g. a fresh tool-call step that never gets a first byte) parks too
   *  instead of ending the turn — see the `willRetry` guard in armWatchdog. */
  private turnEverParked = false;
  /** Resolver for the CURRENT step's manual-retry signal, installed when the
   *  step parks and cleared the moment it un-parks or the step ends. Null means
   *  nothing is parked, which is the entire race guard for the Retry button. */
  private resolveRetry: (() => void) | null = null;
  private lastPrefillReading: PrefillProgress | null = null; // previous reading → toReport's per-batch ETA rate
  // The background read of this chat's opening (local-prewarm.ts). While a turn
  // waits for it, its progress IS the turn's reading progress on screen.
  private readonly warmup = new LocalPrewarm();
  private warmupLast: PrefillProgress | null = null;
  private warmupWaiting = false;

  /** Read this chat's opening into the local engine now, so the next message
   *  reuses it (local-prewarm.ts). Same model, system text, tools and history
   *  as the next request, plus a one-character placeholder message in place of
   *  the user's — everything before it is what the next request will reuse. */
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
    // Prefill progress after the first token would be describing work the user
    // can already see the result of; the notice is a pre-output affordance only.
    if (this.abort == null) return;
    // Proof of life FIRST, before any throttling — a throttled-away report must
    // still reset the stall clock, or the throttle itself could cause a stall.
    this.rearmStallWatchdog?.(); this.rearmSummaryWatchdog?.();   // a summary request still READING is alive too (final review F6)
    // Same local-only gate as the opening estimate below — one rule for the
    // whole affordance, so a hosted provider that ever started reporting
    // progress still can't put a prefill readout on a cloud session. Deliberately
    // BELOW the re-arm above: a report is proof of life whether or not we render
    // it, and gating the re-arm too would let a healthy stream trip the watchdog.
    if (!this.profile.announcePrefill) return;
    const report = toReport(p, this.lastPrefillReading); // kept even when throttled below; other streams ignored
    this.lastPrefillReading = p;
    const isFinal = report.newProcessed >= report.newTotal;
    const now = Date.now();
    if (!isFinal && now - this.lastPrefillEmitAt < 400) return;
    this.lastPrefillEmitAt = now;
    this.emitEvent('assistant-thinking', {
      promptProcessing: {
        // NEW work, not the whole prompt — matching the pre-progress notice's own
        // `newTokens` estimate, so the denominator does not jump (and the
        // percentage fall) the moment the first live report replaces it.
        promptTokens: report.newTotal,
        budgetMs: 0,
        source: this.prefillSource,
        processed: report.newProcessed,
        cached: report.cache,
        etaMs: report.etaMs,
        // The renderer extrapolates between these sparse per-batch reports and
        // needs the measured rate, which is processed/timeMs.
        timeMs: report.timeMs,
      },
    });
  }

  /** What grew the context for the CURRENT step — set when the step opens so the
   *  async progress callbacks can label themselves without re-deriving it. */
  private prefillSource: 'prompt' | 'tool-output' = 'prompt';

  /** USER-INITIATED compaction (the /compact command and the Context popup's
   *  "Compact conversation" button), as opposed to maybeCompact's automatic,
   *  threshold-driven one.
   *
   *  Differences from maybeCompact, all deliberate:
   *   - No `planCompaction` trigger check and no MIN_SUMMARIZE_SPAN thrash guard.
   *     Those exist to stop the AUTOMATIC path burning model calls on its own
   *     initiative; when the user explicitly asks, "you're not full enough yet"
   *     would be the app second-guessing an explicit instruction.
   *   - Emits `compact-summary` WITHOUT `autoCompaction`. That flag exists purely
   *     to let a spontaneous compaction bypass the renderer's `compactionPending`
   *     guard. The manual path already sets `compactionPending` (the dispatcher
   *     does it before calling us), so it must take the ORDINARY route — setting
   *     `auto` here would make the manual marker skip its own pending state.
   *   - Returns a REASON on refusal rather than resolving silently, so the caller
   *     can tell the user why nothing happened (docs/error-message-standards.md).
   *     A silent no-op is what this whole milestone exists to delete.
   *
   *  Takes `this.abort` for the duration: that makes the summary stream
   *  interruptible via interrupt() exactly like a turn's, and makes a concurrent
   *  send() hit the existing re-entrancy guard instead of mutating history
   *  underneath us. Cleared in a finally so a throw can't brick the session. */
  /** U11 — would this conversation fit a model with `contextLength`?
   *  'fits' switches as today; 'needs-summary' asks first; 'too-small' means the
   *  model cannot hold even this session's fixed prompt and a reply, so a summary
   *  could not help. Measured with THIS session's prompt and tools; the ordinary
   *  pre-request check still guards the first request on the new model. */
  fitForWindow(contextLength: number | null | undefined): 'fits' | 'needs-summary' | 'too-small' {
    // WHY: an unknown window is only an assumption (250k cloud / 32k on this computer); don't
    // block a switch on a guess. The pre-request check still applies.
    if (contextLength == null) return 'fits';
    const base = { contextLength, assumedWindow: this.profile.assumedContextWindow, fixedCost: this.requestFixedCost(),
      summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens };
    if (planContextBudget(base).status === 'cannot-fit') return 'too-small';
    const estimatedInput = requestOccupancy({ history: this.history, identity: this.requestSizingIdentity(),
      revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    return planContextBudget({ ...base, estimatedInput }).status === 'fits' ? 'fits' : 'needs-summary';
  }

  /** `targetContextLength` (U11 Summarize and switch): the summary still runs on
   *  the CURRENT model, but the kept tail and the post-compaction check are sized
   *  for the smaller model about to take over, so success means it fits there. */
  async compactNow(focus?: string, targetContextLength?: number): Promise<{ ok: true } | { ok: false; reason: 'turn-in-flight' | 'nothing-to-compact' | 'summary-failed' | 'interrupted' | 'cannot-fit' }> {
    this.opts.assertReady?.();
    if (this.abort) return { ok: false, reason: 'turn-in-flight' };
    // Neither the summariser nor the kept tail may carry an over-limit picture (2026-10-07).
    // WHY below the guard: a running turn owns history; never rewrite it under that turn.
    this.enforceImageLimits();
    this.abort = new AbortController();
    // Idle here (abort was null), so no turn owns this flag; a leftover from the
    // last turn's Stop must not make this summary read as stopped.
    this.interrupted = false;
    const refused = this.windowRefused; this.windowRefused = false;
    try {
      const contextUsedBefore = this._contextUsedTokens;
      const cut = this.compactionCut(true, focus, targetContextLength);
      // Nothing before a safe retained group can be retired.
      if (cut <= 0) return { ok: false, reason: 'nothing-to-compact' };
      const keep = this.history.slice(cut);
      const span = this.history.slice(0, cut);
      if (span.length === 0) return { ok: false, reason: 'nothing-to-compact' };
      const sourceRevision = this.capture.revision;
      let generated: { text: string; usage?: StepUsage; threw?: boolean } = { text: '' };
      try {
        const model = await this.modelFactory(this.binding, {
          serialToolCalls: this.profile.constrainToolArgs && !this.profile.supportsParallelToolCalls,
          onPrefillProgress: () => this.rearmSummaryWatchdog?.(),   // a slow local read must not be timed out while it is progressing
          cacheKey: this.opts.sessionId, helper: this.opts.isSpecialistChild === true,
        });
        // The same tool set a turn would carry, so the summary request's
        // prefix matches the conversation's (see generateSummary).
        generated = await this.summaryWithRetry(model, span, this.buildAiTools(), focus);
      } catch {
        generated = { text: '', threw: true };
      }
      const summary = summaryOrStandIn(generated.text, s => this.compactionCandidateFits(s, keep, focus, targetContextLength), span,
        !this.interrupted && !generated.threw && targetContextLength === undefined && (refused || this.planNow().plan.replyCap <= 0));
      // WHY: Stop is not a model failure; say so, so the user is not told to
      // retry. `interrupted`, not the abort signal: the stall timeout aborts too.
      if (this.interrupted) return { ok: false, reason: 'interrupted' };
      // FAIL-SAFE: a failed or empty summary leaves history untouched.
      if (!summary.trim()) return { ok: false, reason: 'summary-failed' };
      if (!this.compactionCandidateFits(summary, keep, focus, targetContextLength))
        return { ok: false, reason: targetContextLength === undefined ? 'summary-failed' : 'cannot-fit' };
      // Commit the new history BEFORE announcing it, for the same reason as the
      // automatic path: the event carries the occupancy this rewrite leaves
      // behind, and emitEvent runs its listeners synchronously.
      //
      // Fix 2 (2026-08-11): same reasoning as maybeCompact above — the manual
      // /compact path discards the summarized span exactly the same way, so
      // the dedupe cache must be cleared here too or it keeps vouching for
      // images this summary just removed.
      const estimateBeforeSummary = this.rewriteBaseline();
      const replacement = [markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${summary}` } as ModelMessage), ...keep];
      const summaryUsage = this.takeSummaryUsage();   // WHY: same as maybeCompact
      const committed = await this.commitSummaryCandidate({
        summary, retainedFromUuid: this.retainedTurnStart(cut),
        contextUsedAfter: this.previewReprojectedContext(estimateBeforeSummary, replacement),
        ...(contextUsedBefore === null ? {} : { contextUsedBefore }),
        ...(summaryUsage ? { usage: this.priceSummaryUsage(summaryUsage) } : {}),
      }, cut, sourceRevision);
      if (!committed) { this.restoreSummaryUsage(summaryUsage); return { ok: false, reason: 'summary-failed' }; }
      this.shownImages.clear();
      this.servedReads.clear(); this.servedSkills.clear(); // same reason as maybeCompact
      this.history = replacement;
      this.reconcileTriggerVisibility();
      this.historyOrigins = [null, ...this.historyOrigins.slice(cut)];
      this.reprojectContextUsed(estimateBeforeSummary);
      this.emit('transcript-event', committed);
      const summaryUuid = committed.uuid;
      this.prefixMoved = true;   // same as the auto path: the next request is a known full miss
      this.historyOrigins[0] = [summaryUuid];
      this.capture.recordEvent(summaryUuid);   // same reasoning as maybeCompact's
      this.capture.markSummary(summaryUuid, this.historyOrigins[1]?.[0]);
      this.legacyReopenFit = false; // WHY: the committed summary ends reconstructed-prefix recovery.
      return { ok: true };
    } finally {
      this.abort = null;
    }
  }

  /** /clear as a CONTEXT BARRIER (M3 item 2, Destin's call 2026-07-26).
   *
   *  The session JSONL is append-only with a write-once header, so "clear"
   *  genuinely cannot erase history. Instead it drops the model's in-memory
   *  history and appends a `context-clear` marker; `rebuildHistory` treats that
   *  marker as a barrier on resume, so the model never sees anything before it
   *  while the conversation keeps its file, its id and its full readable
   *  scrollback. Chosen over "start a new session" so a reset doesn't scatter
   *  half-conversations through the user's history.
   *  Refuses while a turn is in flight rather than yanking history out from
   *  under a running turn — the same reasoning (and the same honest coded
   *  refusal) as compactNow. */
  clearHistory(): { ok: true } | { ok: false; reason: 'turn-in-flight' } {
    this.opts.assertReady?.();
    if (this.abort) return { ok: false, reason: 'turn-in-flight' };
    const estimateBefore = this.rewriteBaseline();
    this.history = [];
    this.reconcileTriggerVisibility();
    this.historyOrigins = [];
    // What the model still holds after the barrier: the system prompt and the
    // tool schemas, not the conversation. Without this the status bar kept
    // showing the pre-clear window — the sharpest form of the staleness, since
    // /clear is exactly when a user looks at the chip to confirm it worked.
    const contextUsedAfter = this.reprojectContextUsed(estimateBefore);
    this.prefixMoved = true;   // the next request shares nothing with the last one — a known full miss
    // No seed: empty capture advances revision, invalidating pre-clear checkpoints.
    this.capture.reset();
    this.legacyReopenFit = false; // WHY: post-clear history is wholly live, never eligible for recovery trimming.
    // Fix 1 (CRITICAL, 2026-08-11): the dedupe cache must not outlive the
    // history it was vouching for. Left alive, a model that re-Reads an
    // unchanged file after /clear gets "already visible earlier in this
    // conversation" — now FALSE, since that earlier delivery is gone — paired
    // with no image ever being attached again for the rest of the session
    // (barring an unrelated mtime change). Clearing here makes the next Read
    // of that file deliver for real, matching what "already visible" claims.
    this.shownImages.clear();
    this.servedReads.clear(); // G-11: same contract — the served Read results are gone with the history
    this.servedSkills.clear();
    // Emitted (not just persisted) so the store appends it through the host's
    // normal chain AND every attached surface — other windows, the remote web
    // client — learns the conversation was cleared. On replay this same event
    // resets the visible timeline, keeping what the user sees after a restart
    // identical to what they saw when they cleared.
    this.emitEvent('context-clear', { contextUsedAfter });
    return { ok: true };
  }

  private compactionCandidateFits(summary: string, keep: ModelMessage[], focus?: string, contextLength?: number): boolean {
    const plan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: contextLength ?? this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(),
      summaryOverhead: Math.ceil(summarizePrompt(focus).length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens });
    // WHY: a complete summary is not necessarily an effective one. Validate
    // actual finished text with current tools and the untouched retained tail
    // before changing the accepted history or publishing a completion marker.
    const candidate: ModelMessage[] = [
      { role: 'user', content: `[Earlier conversation summary]\n${summary}` }, ...keep,
    ];
    return validateCompactionCandidate(plan, this.history, candidate) === 'fits';
  }

  private compactionCut(manual = false, focus?: string, targetContextLength?: number): number {
    const plan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: targetContextLength ?? this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt(focus).length / APPROX_CHARS_PER_TOKEN),
      maxTokens: this.maxOutputTokens });
    // Explicit manual compact may retire history below the automatic threshold;
    // it still returns a no-op when no complete prefix can be retired. A switch
    // uses the target model's own tail allowance: it is already the smaller one.
    const tail = manual && targetContextLength === undefined
      ? Math.min(plan.tail, Math.floor(estimateTokens(this.history) / 2)) : plan.tail;
    return selectCompactionCut(this.history, tail);
  }

  /** Model-generated summary of the retired span. Only the summarizer's tool
   * output copy may be shortened; the accepted history is never front-trimmed.
   * WHY: incomplete streams and failed fits must leave history untouched. */
  private async generateSummary(model: LanguageModel, span: ModelMessage[], aiTools: Record<string, any>, focus?: string, nudge: false | 'prose' | 'template' = false): Promise<{ text: string; usage?: StepUsage; threw?: boolean }> {
    // The summariser reads what was said and done, never the model's thinking (pi; plan §1d item 8). Request copy only.
    span = withoutReasoning(span);
    // Preserve the whole retired prefix. The old hard trim removed messages
    // from the front of this span, potentially losing the original request or
    // a paired tool batch before the model could summarize either.
    // Provenance rides at the END of the instruction so the span stays
    // byte-identical to what the provider cached (see summaryProvenanceNote).
    // WHY the nudge (retry only): the first answer was junk, often a tool call from a small model; say plainly what is wanted.
    const instruction = summarizePrompt(focus) + summaryProvenanceNote(span)
      + (nudge === 'prose' ? '\n\nReply with the written summary only, as plain text. Do not call any tool or write tool-call markup.' : nudge === 'template' ? `\n\n${SUMMARY_NUDGE}` : '');
    const instructionTokens = Math.ceil(instruction.length / APPROX_CHARS_PER_TOKEN);
    const plan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: this.opts.contextLength ?? null,
      fixedCost: requestFixedTokens(this.systemText, aiTools), summaryOverhead: instructionTokens,
      maxTokens: this.maxOutputTokens });
    // WHY: the summary has its own output allowance. An oversized tool result
    // may push this request past that limit between steps; shorten only its
    // summarizer copy, largest first, never the accepted history or recent tail.
    const spanBudget = plan.contextLength - plan.fixedCost
      - messageTokens({ role: 'user', content: instruction }) - plan.summaryAllowance - plan.margin
      - 32; // SDK wire envelope/role conversion varies by provider; leave small additional headroom.
    if (spanBudget <= 0 || plan.summaryAllowance <= 0) {
      this.summaryInputCannotFit = true;
      return { text: '' };
    }
    const bounded = fitSummaryToolOutputs(span, spanBudget);
    if (!bounded) {
      this.summaryInputCannotFit = true;
      return { text: '' };
    }
    // WHY the request is shaped like the CONVERSATION's own request (cache
    // follow-ups item 4, 2026-09-10): the span IS the front of the history, so
    // a request that starts with the same system text, the same tools and the
    // same messages — then one instruction — begins with exactly the bytes the
    // provider just cached for the chat. On OpenAI/ChatGPT, DeepSeek and
    // llama.cpp (prefix-hash caches) the whole span reads warm instead of being
    // billed again at full price; the summary used to be a fresh "You compress
    // conversation history" prompt with no tools and images stripped, which
    // matched nothing. Same profile options as the chat request for the same
    // reason: a stripped image is a different byte. `toolChoice: 'none'` makes
    // a tool call impossible (no retry ladder); Anthropic's SDK drops the tools
    // on 'none', so there this is simply the plain 1x request it always was —
    // and prompt-cache.ts gives a summary no cache marker for exactly that reason.
    const streamArgs: Parameters<AiSdk['streamText']>[0] = {
      model,
      system: this.systemText,
      messages: [...adaptForWire(withoutThinking(bounded), {   // WHY withoutThinking: thinking rule 8 — the summariser never reads the model's reasoning
         nativeImageToolResults: this.profile.nativeImageToolResults, supportsVision: this.profile.supportsVision }), { role: 'user', content: instruction } as ModelMessage],
      maxOutputTokens: plan.summaryAllowance,
      toolChoice: 'none',
      abortSignal: this.abort!.signal,
    };
    if (Object.keys(aiTools).length > 0) streamArgs.tools = aiTools;
    // A summary is a helper: the lowest thinking the model allows, so thinking cannot empty its allowance.
    const summaryReasoning = await this.reasoningPolicy.optionsFor({ model, maxOutputTokens: plan.summaryAllowance, helper: true });
    if (Object.keys(summaryReasoning).length > 0) streamArgs.providerOptions = summaryReasoning;
    const result = withChatGptRequest(this.opts.sessionId, 'summary', () => ai().streamText({ ...streamArgs, messages: encodeImagesForWire(streamArgs.messages as ModelMessage[]) }));  // WHY: same once-per-image base64 as the chat request

    // Read fullStream so reasoning counts as activity and the final output is
    // accepted only when the provider reports a normal stop. Race every read
    // against cancellation/watchdogs because local providers may ignore abort.
    const iterator = result.fullStream[Symbol.asyncIterator]();
    const abortSignal = this.abort!.signal;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let active = false;
    let stopped = false;
    let resolveStop!: () => void;
    const stopPromise = new Promise<'stop'>((resolve) => {
      resolveStop = () => { stopped = true; clearTimeout(stopTimer); resolve('stop'); };
      if (abortSignal.aborted) { resolveStop(); return; }
      abortSignal.addEventListener('abort', resolveStop, { once: true });
      const arm = () => {
        clearTimeout(stopTimer);
        stopTimer = setTimeout(() => { this.abort?.abort(); resolveStop(); }, active ? 60_000 : 5 * 60_000);
      };
      this.rearmSummaryWatchdog = () => { active = true; arm(); };
      arm();
    });

    try {
    let text = '';
    while (true) {
      const nextPromise = iterator.next();
      const chunk = await Promise.race([nextPromise, stopPromise]);
      if (chunk === 'stop') {
        nextPromise.catch(() => {});
        iterator.return?.().catch(() => {});
        break;
      }
      if (chunk.done) break;
      const part = chunk.value;
      if (part.type === 'text-delta') text += part.text;
      if (part.type === 'text-delta' || part.type === 'reasoning-delta') this.rearmSummaryWatchdog?.();
    }
    // The summary call's own usage, raced against the SAME stop promise so it
    // can never reintroduce the hang C1 exists to prevent: after a clean finish
    // result.usage settles at once; after an abort/timeout it may never settle,
    // and the race returns without it. It rides the compact-summary event
    // (cache follow-ups item 4) instead of being folded into turnUsage, which
    // sums the CONVERSATION's requests — a summary is a different request whose
    // cost used to vanish entirely.
    // Bookkeeping must never cost the payload: a rejected usage or metadata
    // promise (a provider error surfaced after the text, a malformed usage
    // frame) reads as "no reading", and the summary text is still returned
    // (review finding 2). Metadata rides along so a local summary's cache_n and
    // an OpenRouter summary's cache writes are counted like a step's are.
    let usage: StepUsage | undefined;
    const settled = await Promise.race([
      Promise.all([result.usage, result.providerMetadata, result.finishReason]).then(([u, meta, finishReason]) => ({ u, meta, finishReason }), () => 'stop' as const),
      stopPromise,
    ]);
    let complete = false;
    if (settled !== 'stop') {
      const { u, meta, finishReason } = settled;
      complete = finishReason === 'stop' && text.trim().length > 0;
      usage = { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, ...cacheTokensForStep(u, meta) };
    }
    return { text: complete && !stopped ? text.trim() : '', usage, ...(settled === 'stop' ? { threw: true } : {}) };   // 'stop' here = the request failed, timed out or was stopped: not an answer
    } finally {
      clearTimeout(stopTimer);
      abortSignal.removeEventListener('abort', resolveStop);
      this.rearmSummaryWatchdog = null;
    }
  }

  /** Run a user-invoked skill (/skill-name, M3 item 1).
   *
   *  Same turn machinery as send(), with ONE difference that matters: the
   *  transcript event is `skill-invoked`, not `user-message`. The model's history
   *  gets the full instructions; the UI gets a compact card. Sending the body as
   *  a user message rendered 26k characters of SKILL.md as a chat bubble
   *  (Destin, 2026-07-28) — the timeline should show what the user DID.
   *
   *  The body is persisted on the event so `rebuildHistory` can restore the same
   *  model history on resume. Without it a resumed conversation would replay a
   *  turn whose opening move has no visible cause.
   */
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
    // WHY: asking again with the same thinking and cap would only hit the same wall.
    this.resumeThinkingOff = this.thinkingCutoffEnded;
    return this.beginTurn(null, () => '');
  }   // Try again / Keep going: CONTINUE_TURN_TEXT's WHY
  /** WHY: keep composer text byte-identical for optimistic bubble dedup;
   * image parts ride alongside it, and paths persist for replay. */
  async send(text: string, attachments: string[] = [], modelAttachments?: ModelAttachment[]): Promise<void> {
    // Persist paths for image replay; keep no-attachment event shape unchanged.
    // WHY modelAttachments: the model reads the prepared copy where one exists,
    // while the event's `attachments` keeps the picker path the UI shows.
    return this.beginTurn(text, () => this.emitEvent('user-message', userMessageData(text, attachments, modelAttachments)),
      modelAttachments ?? attachments);
  }

  /** Task 4 (native specialists, background execution) — inject a background
   *  specialist's finished report (or typed failure) as a full, real turn.
   *  Same turn machinery as send()/runSkill(), with ONE difference: the
   *  `user-message` event carries `data.injected: 'specialist-report'` — a
   *  data-field extension (shared/types.ts), never a new event type, so a
   *  renderer that doesn't know the field yet still shows a plain message.
   *
   *  WHY a real turn and not a history-only splice: the model needs to
   *  actually SEE and reason about the report on its next step, which means
   *  it has to go through the model exactly like any other turn — this is
   *  not a status update, it is new information the parent must act on.
   *  Callers (NativeSessionHost.runTurns) are responsible for only calling
   *  this at an idle boundary — beginTurn's own re-entrancy guard would throw
   *  if it were called mid-turn, by design. A report that finishes while a turn
   *  runs is NOT turned into a second turn: the driver splices it history-only
   *  at its own safe gaps (spliceNotice, appended at the tail, never inside a
   *  stream, tool run or call/result group — role alternation and the local
   *  prompt cache prefix depend on that). */
  async runNotice(text: string, meta?: InjectedMeta): Promise<void> {
    // G-1: the discriminant tells the renderer which card folds this turn —
    // a Task card (specialist report) or a Bash card (shell-complete).
    const injected = injectedLabel(meta);
    return this.beginTurn(text, () => this.emitEvent('user-message', {
      text, injected,
      // Structured header data for the renderer's SpecialistReportCard —
      // optional so every existing caller/test that passes text alone is
      // unchanged; the card falls back to the prose when it's absent.
      ...(meta ? { injectedMeta: meta } : {}),
    }), [], true);
  }

  /** The quiet twin of runNotice: the same text and the same `user-message`
   *  transcript event, but NO model turn — the report goes into history and
   *  the model reads it at the start of the next turn the user begins.
   *  Used only after a Stop (NativeSessionHost.holdDeliveries): the user asked
   *  for silence, so a finished helper must not be the thing that breaks it.
   *  Consecutive user-role history entries are a shape every provider we ship
   *  already accepts: the retired per-turn `<specialists-status>` block ran it
   *  in production for weeks, and `<project-rule>` injections still do.
   *  Same idle-only precondition as runNotice: never mid-turn. */
  // Card #148: a helper's or background command's finished report used to wait for the turn to END
  // (or for the next human message), so the assistant could sit idle with a report pending. The host
  // now hands it over at the driver's own safe gaps: after a completed response, after the first empty
  // response, after a complete tool batch. Never during a stream, a tool run or a compaction.
  private deliveryBoundary?: () => Promise<void>;
  // WARNING for future callers: this is a SESSION-WIDE flag, true for the whole await of the host's drain, not a
  // permission handed to one call. While it is true, ANY spliceNotice on this session skips the "turn in flight"
  // refusal. That is safe only because the driver is serialized and parked at its gap while the drain runs, and
  // the host's drain is the only caller. Never call spliceNotice from elsewhere during that window, and never await
  // anything slow or unrelated inside the drain callback. (Narrowing it to a per-call token would need the token
  // threaded through the host's drainDeliveries/deliverNotice; not done.)
  private atDeliveryBoundary = false;

  /** Host-owned drain; only the serialized driver invokes it, after accepted groups. */
  setDeliveryBoundary(drain: () => Promise<void>): void { this.deliveryBoundary = drain; }

  /** A helper or background command of this chat is still running (the host's own list). */
  private backgroundWorkRunning(): boolean {
    try { return /\brunning\b/i.test(this.opts.toolServices?.specialists?.listStatus(this.opts.sessionId) ?? ''); } catch { return false; }
  }

  /** True when the drain added anything to history (the caller then runs another step). */
  private async absorbBackgroundResults(): Promise<boolean> {
    if (!this.deliveryBoundary || this.interrupted || this.abort?.signal.aborted) return false;
    const before = this.history.length;
    // WHY: allow history-only splicing in this narrow gap; never a reentrant send, never a split
    // tool-call/result group, never a reset of the human-approval step counter.
    this.atDeliveryBoundary = true;
    try { await this.deliveryBoundary(); }
    finally { this.atDeliveryBoundary = false; }
    return this.history.length !== before;
  }

  async spliceNotice(text: string, meta?: InjectedMeta): Promise<void> {
    // WHY: a quiet history mutation must obey the same startup gate as a model turn.
    this.opts.assertReady?.();
    if (this.abort && !this.atDeliveryBoundary) {
      throw new Error('HarnessSession: spliceNotice called while a turn is in flight — callers must only splice at an idle boundary.');
    }
    const injected = injectedLabel(meta);
    const uuid = this.emitEvent('user-message', { text, injected, ...(meta ? { injectedMeta: meta } : {}) });
    this.history.push(markAppGenerated({ role: 'user', content: text }));
    this.historyOrigins.push([uuid]);
    // WHY (cache Stage 4): this push is exactly beginTurn's user push — the
    // message text IS the emitted event's text — so it must be recorded the
    // same way. Without this the store has no event to reference and falls
    // back to copying the whole report into the private sidecar as a literal,
    // which both duplicates transcript content and fails publication outright
    // once a report exceeds the 64 KiB literal bound.
    this.capture.recordEvent(uuid);
  }

  /** Parts for a user message's attachments (pictures, then a note per picture
   *  the model did NOT get — image-history.ts → userAttachmentParts), or [] when
   *  the model cannot see images / none were attached. */
  private imagePartsFor(entries: ModelAttachment[]): UserPart[] {
    if (!entries.length || !this.profile.supportsVision) return [];
    return userAttachmentParts(entries, this.imageLimits);
  }

  /** Resolve a tool's promised image paths into deliverable parts, charging the
   *  per-turn budget and the per-session dedupe, and AMENDING the result text
   *  with a named note for every skip — the note rides the same text the model
   *  and the transcript see, so promise and delivery can never disagree.
   *  `budget` is a beginTurn-scoped local shared across every tool call in the
   *  turn (mutated in place), which is what makes the count/byte caps PER-TURN
   *  rather than per-call.
   *
   *  No `!this.profile.supportsVision` check here, unlike imagePartsFor's
   *  sibling gate above — deliberately, not an oversight (2026-08-11 review).
   *  It's already double-covered: the Read tool gates on vision before it ever
   *  PROMISES a path, and wire-adapter.ts strips/relabels images for
   *  non-vision caps at request-build time. A third gate here would be
   *  redundant, not safer. */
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
      // The tool already stat'd this file before promising it (resolve-before-
      // promise, Task 4) — but time passed between that stat and this delivery,
      // so it can have vanished. Re-stat rather than trust the promise. The
      // reader below says WHY it declined, so only the mtime is kept here.
      // WHY the label in EVERY note below, never `p`: a prepared derivative's path is
      // the hashed cache file (<hash>-contact.png); the model knows it as contact.png.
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
      // WHY the session's limits: a picture over the provider's pixel budget is
      // refused HERE, before it enters history — once in, every later request
      // would resend it and the provider would reject the whole conversation.
      const img = readImageFromDisk(p, this.imageLimits);
      if (!img.ok) {
        // Name the real cause (error-message-standards.md). The oversized note is
        // the shared basename form so reopen rebuilds the identical text.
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
      // Fix 3 (2026-08-11 review): carry the file's own basename through so
      // toolResultPart can label the part with it instead of the tool's name —
      // see that method for why an unset filename defeats the point.
      // imageLabels (when the tool supplied them) replaces it: a prepared
      // derivative is named by its ORIGINAL file, never its cache name.
      images.push({ path: p, mediaType: img.mediaType, data: img.data, filename: label });
    }
    // WHY labels only when supplied: the event persists them so reopen names the
    // file the same way; without them the basename rule already agrees.
    return { text, images, ...(payload.imageLabels ? { labels: images.map((i) => i.filename) } : {}) };
  }

  /** WHY: busy input shares the opening send's durable event/image/capture path. */
  private acceptUserMessage(text: string, modelPaths: ModelAttachment[], emit: () => string, appGenerated = false): void {
    appendUserHistory(text, modelPaths, emit, appGenerated, paths => this.imagePartsFor(paths),
      markAppGenerated, this.history, this.historyOrigins, uuid => this.capture.recordEvent(uuid));
  }

  /** Restore an unaccepted ready head before the host's next drain. */
  private acceptReadyBusyMessage(): boolean {
    // WHY the same event rule as send(): a message queued behind a running turn
    // must reach the model as its prepared copy and persist it identically.
    return claimBusyMessage(this.opts.takeReadyBusyMessage, item => this.acceptUserMessage(
      item.text, item.modelAttachments ?? item.attachments, () => this.emitEvent('user-message',
        userMessageData(item.text, item.attachments, item.modelAttachments))));
  }

  /** `emit` distinguishes user sends from skill invocation; the driver is shared.
   *  `attachments` is what the MODEL reads (prepared copies where they exist). */
  private async beginTurn(text: string | null, emit: () => string, attachments: ModelAttachment[] = [], appGenerated = false): Promise<void> {
    this.opts.assertReady?.();
    // Never overwrite the active turn's single-slot state.
    if (this.abort) {
      throw new Error('HarnessSession: a turn is already in flight — callers must serialize send()/runSkill() per session.');
    }
    this.interrupted = false; this.windowRefused = false;
    this._currentUsageProgress = null;
    this.bashOutputReadsThisTurn = 0;   // G-1 (D7): the cap is per TURN, notice turns included
    if (text !== null) this.acceptUserMessage(text, attachments, emit, appGenerated);
    else if (this.history.at(-1)?.role === 'assistant') { this.history.push(markAppGenerated({ role: 'user', content: CONTINUE_TURN_TEXT })); this.historyOrigins.push(null); this.capture.mutated(); }
    this.abort = new AbortController();
    this.turnEverParked = false;   // cleared at the start of every turn — see field WHY
    this.lastStepPromptTokens = 0;   // a new turn always begins with a full prefill

    const startedAt = Date.now();
    const turnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, expectedRebuild: false };
    // Limits/honest-numbers state for this turn (plan 2026-12-18). A cap lowered by a provider refusal and the usage of
    // failed attempts belong to one turn only.
    this.turnCapOverride = undefined; this.failedAttemptUsage = { inputTokens: 0, outputTokens: 0 };
    let turnReasoningTokens = 0;          // subset of turnUsage.outputTokens (usage record field `reasoningTokens`)
    const turnStepUsages: StepUsage[] = [];   // per request, so a tiered rate card is applied per request (pricing.ts costForSteps)
    let turnFailedEstimate = { inputTokens: 0, outputTokens: 0 };   // estimated usage of failed attempts, already inside turnUsage
    /** Fold the usage of attempts that failed and were retried into this turn's total. */
    const foldFailedAttempts = () => {
      const f = this.takeFailedAttemptUsage();
      if (f.inputTokens === 0 && f.outputTokens === 0) return;
      turnUsage.inputTokens += f.inputTokens; turnUsage.outputTokens += f.outputTokens;
      turnFailedEstimate = { inputTokens: turnFailedEstimate.inputTokens + f.inputTokens, outputTokens: turnFailedEstimate.outputTokens + f.outputTokens };
      turnStepUsages.push({ ...f, cacheReadTokens: 0, cacheCreationTokens: 0 });
    };
    // Display-only ledger: the final/abandoned ledger above still bills estimated
    // output for silent steps. A live event must never present that as measured.
    const measuredTurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, expectedRebuild: false };
    let allStepsMeasured = true;
    // Set the instant this turn's usage ships, so no second exit can report the
    // SAME tokens again — turn-complete's own emit can throw (a transcript-event
    // listener is the host's persistence wire), which lands in the catch below.
    let usageReported = false;
    /** This turn's spend so far, priced, for an exit that will never reach
     *  turn-complete — an interrupt or a provider error.
     *
     *  WHY (fix 2026-09-16): `turn-complete` is the only event that carried
     *  usage, and every abandoned exit `return`s before it. A five-step turn that
     *  read 300k tokens and wrote 8k before the user pressed Stop therefore
     *  contributed ZERO to In/Out/Cached/Cost — requests that were completed and
     *  billed. Pressing Stop is ordinary working style, not an edge case, so the
     *  chip drifted arbitrarily low for anyone who does it.
     *
     *  Reports only what whole STEPS reported: the in-flight step's own usage is
     *  deliberately not awaited on the interrupt path (consumeStep returns zeros
     *  rather than risk a promise that never settles), and the already-summed
     *  prior steps are what this recovers. The provider-cost self-check is
     *  untouched — an abandoned turn still enters neither side of it, so the
     *  comparison stays honest.
     *
     *  Returns NO key at all when nothing was measured: a fabricated zero would
     *  read as "we checked and this turn was free" (docs/error-message-standards). */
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
    // WHY snapshot the rate card and the model id HERE, at turn start: a model
    // swap (setBinding) while this turn is still streaming used to re-price
    // every token the OLD model had already produced at the NEW model's rate,
    // and label the turn with the new model's name — measured 2026-08-27 as a
    // $7 turn reported as $70. The model that actually ran this turn was
    // resolved once at the top of send() (this.binding, below), so its price
    // is fixed the same way. setBinding's own doc ("next turn uses the new
    // binding") and the pricing field's ("a turn is never repriced
    // retroactively") describe exactly this.
    const turnPricing = this.opts.pricing;
    const turnFree = this.opts.free;
    const turnModelId = this.binding.modelId;
    const turnContextLength = this.opts.contextLength;   // same reason: the gauge is for the window this turn ran in
    // The PROVIDER's own bill for this turn, summed over the same steps
    // turnUsage covers, so the two figures are comparable.
    //
    // WHY the two counters: the provider bills per REQUEST while costForUsage
    // prices a whole TURN of N steps. Summing both is only honest while both
    // sums cover the SAME steps. A turn where some steps reported a cost and
    // some did not (a mid-turn model swap to a provider that reports nothing,
    // or a response that simply omitted the field) would otherwise publish
    // part of a bill next to all of a turn — a fake disagreement, silently, in
    // the cheap direction. When the counts differ, the turn reports no
    // provider figure at all.
    let turnProviderCostUsd: number | undefined;
    let stepsCounted = 0;
    let stepsWithProviderCost = 0;
    /** The turn's dollar figure to SHOW: the provider's own bill when every counted step reported one (plus our estimate
     *  for failed attempts, which the provider's per-request figures do not include), else our estimate (pricing.ts
     *  preferredCostUsd). `estimated` defaults to the tier-aware estimate over the whole turn. */
    const shownCostUsd = (estimated: number | null = costForSteps(turnStepUsages, turnUsage, turnPricing)): number | null => {
      const covered = stepsCounted > 0 && stepsWithProviderCost === stepsCounted && turnProviderCostUsd !== undefined;
      const failedCost = costForUsage({ ...turnFailedEstimate, cacheReadTokens: 0, cacheCreationTokens: 0 }, turnPricing) ?? 0;
      return preferredCostUsd({ free: turnFree, providerCostUsd: covered ? turnProviderCostUsd! + failedCost : undefined, estimatedCostUsd: estimated });
    };
    const turnServedBy: string[] = []; // card #69: distinct serving companies this turn
    // Time spent GENERATING, summed over the turn's steps. Not wall-clock: a turn
    // includes prefill, tool execution and permission waits, and dividing output
    // tokens by all of that reports a decode speed several times slower than the
    // model's real one (found in the 2026-07-28 audit).
    let generationMs = 0;
    const recentCalls: string[] = [];           // doom-loop window (turn-level)
    const imageBudget = { count: 0, bytes: 0 };  // per-turn image delivery budget (spec "Budgets")
// WHY: specialist work is bounded by its narrow tool set, parent-managed
    // lifecycle controls, and the delegation spawn backstop—not an arbitrary
    // per-child action count. Root sessions preserve any explicit step limit.
    const maxSteps = this.opts.isSpecialistChild
      ? undefined
      : this.opts.harness.limits?.maxSteps;
    let stepsSinceApproval = 0;
    // WHY (Destin, 2026-09-28 PR-review deck Q-2): a message you send mid-task
    // is you taking part, so the "keep going?" count starts over whenever one
    // joins the running turn — as it did when every message began a new turn.
    const absorbReadyMessage = (): boolean => {
      if (!this.acceptReadyBusyMessage()) return false;
      stepsSinceApproval = 0;
      return true;
    };
    // Consecutive contentless steps (empty-step recovery, spec 2026-08-21).
    // The single silent retry is allowed only at count 1; any real step resets
    // it, so an all-empty turn costs exactly two provider calls.
    let consecutiveEmptySteps = 0;
    const recovery = newRecoveryState();   // what this turn has spent on cut-off recovery (truncation-recovery.ts)
    // WHY: Keep going after a thinking cut-off starts with thinking off and a bigger cap (see continueTurn).
    // WHY resolved at the first step, where the model exists (review F3/F5/F6): the retry's options depend on the model's facts and real maximum.
    let resumeRetryPending = this.resumeThinkingOff;
    this.pendingStepOptions = undefined;
    this.resumeThinkingOff = false; this.thinkingCutoffEnded = false;
    let stopReason = 'end_turn';
    // Latest step's partial text — the ONLY thing the catch pushes to history
    // (earlier steps already pushed their assistant + tool messages). Reset per
    // step; an immediate-error retry never touches it (it emits nothing before
    // it throws), and a manual Retry (runStreamOnce's 'retry' branch) clears it
    // itself via reportPartial('') — see that branch for why.
    let partialAssistantText = '';

    try {
      // A background read of this chat's opening still going: wait for it rather
      // than read the same text twice side by side (local-prewarm.ts), showing its
      // progress as this turn's. Then only what came after it counts as new.
      const warm = await this.warmup.beforeTurn(this.abort.signal, () => {
        this.warmupWaiting = true;
        if (this.warmupLast) this.emitPrefillProgress(this.warmupLast);
      });
      this.warmupWaiting = false;
      if (warm && warm.modelId === this.binding.modelId && warm.prefix.every((m, i) => this.history[i] === m)) this.lastStepPromptTokens = warm.promptTokens;
      // Serial-only when the profile constrains args AND the model can't do parallel
      // tool calls (spec §4.2 — small local models): the factory injects
      // parallel_tool_calls:false on the local-engine branch. Cloud factories ignore it.
      const model = await this.modelFactory(this.binding, {
        serialToolCalls: this.profile.constrainToolArgs && !this.profile.supportsParallelToolCalls,
        // Live prefill progress → the same assistant-thinking notice the estimate
        // already drives, so the UI upgrades from "reading N tokens" to a real
        // percentage and countdown without a second event type.
        onPrefillProgress: (p) => this.emitPrefillProgress(p),
        cacheKey: this.opts.sessionId, helper: this.opts.isSpecialistChild === true,
      });
      const modelContinuationBinding = this.continuationKey(model);
      if (modelContinuationBinding !== this.continuationBinding) {
        // WHY: account refresh/switch is observable only when the next factory
        // runs. Fence old ciphertext before constructing that request even when
        // no host setBinding call occurred.
        if (this.continuationBinding !== undefined) this.stripOpenAIContinuation();
        this.continuationBinding = modelContinuationBinding;
      }
      // Thinking rules 2/setting: foreign or switched-off thinking leaves before this step's request is built.
      this.dropForeignThinking(modelContinuationBinding, openAIContinuationBinding(model) !== undefined);
      const aiTools = this.buildAiTools();       // {} when no tools → v0 chat path

      // Tracks the LAST step's real input-token count (from provider usage) so
      // the next iteration's compaction check triggers on ACTUAL context pressure
      // rather than a chars/4 estimate. 0 on the first iteration → maybeCompact
      // falls back to an estimate (usually well under trigger for a fresh turn).
      let lastInputTokens = 0;
      // Paired with lastInputTokens to answer "how full is the window?". The LAST
      // step's prompt already contains the whole conversation (system + every
      // prior message + every tool result), so lastIn + lastOut is what the next
      // turn's prompt starts from. The summed turnUsage below CANNOT answer this:
      // it re-counts the entire history once per step, so a 5-step turn reports
      // roughly 5x the real occupancy (Destin, 2026-07-28).
      let lastOutputTokens = 0;
      // WHY: oxlint's no-unreachable-loop treats the labeled break paths as
      // exhaustive, although successful tool steps reach the bottom and loop.
      // Multi-step scripted tests verify this continuation into the next request.
      // oxlint-disable-next-line no-unreachable-loop
      turnLoop: while (true) {
        // Reset per STEP (not per retry attempt inside withRetry): the required
        // immediate-error retry never needs this reset itself, since it emits
        // nothing before it throws. A manual Retry is the opposite case — it CAN
        // emit before parking — so that branch clears this on its own
        // (reportPartial('') in runStreamOnce's 'retry' case) rather than relying
        // on this per-step reset to have caught it.
        //
        // WHY at the very TOP, ahead of the steer drain and maybeCompact (fix
        // pass, review finding 4): both of those run before the next step, and a
        // throw out of either lands in send()'s catch — which pushes whatever
        // partial is still held. Reset any later and the PREVIOUS step's text,
        // already pushed and already accepted, would be pushed a SECOND time as
        // a fresh assistant message (and re-accepted against a consumed attempt).
        partialAssistantText = '';
        // WHY: steering applies at the child's next iteration boundary — a
        // tool call is never cut. History-only, like injectPathTriggers: not a
        // transcript event, so it costs nothing on the frozen emit surface.
        if (this.pendingSteers.length > 0) {
          for (const s of this.pendingSteers.splice(0)) {
            this.history.push({ role: 'user', content: `<steer>\n${s}\n</steer>` });
            this.historyOrigins.push(null);
            this.capture.mutated();   // history-only, exactly like an injection
          }
        }
        // Check the NEXT request after steers, tool results and new input. A
        // prior step's measured input alone cannot represent these additions.
        await this.maybeCompact(model, aiTools);
        // Consume the prefix-moved flag into THIS request: everything above
        // (compaction, a swap between turns) has had its say, and the request
        // below is the one that pays for it. See the field's WHY.
        if (this.prefixMoved) { turnUsage.expectedRebuild = true; this.prefixMoved = false; }
        // One step = one streamText consumption. withRetry wraps the whole
        // CONSUMPTION (not just the streamText call): the SDK surfaces provider
        // errors as {type:'error'} fullStream parts AND rejected promises, so
        // only wrapping the call would miss them (verified ai@7 facts).
        // WHY: all retries belong to this logical step, not newly allocated steps.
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
            // WHY (plan §4; pi's overflow module, cases 2-3): some providers never report an overflow as an error. MiMo trims
            // the prompt to fill the window and answers "length" with ZERO output; treat that as the overflow it is
            // (summarise once, retry). The other case (z.ai accepts an over-window request and answers) already has its
            // real prompt size in the usage, which makes the NEXT request's compaction check fire, so it is not retried.
            if (!step.interrupted && silentOverflowKind({ finishReason: step.finishReason, inputTokens: step.usage.inputTokens,
                cacheReadTokens: step.usage.cacheReadTokens, outputTokens: step.usage.outputTokens, contextWindow: this.opts.contextLength }) === 'filled-window-no-room'
                && !overflowRetried && !step.text.trim() && step.toolCalls.length === 0) {
              this.capture.abandonAttempt(step.attempt);
              throw new SilentContextOverflow('filled-window-no-room');
            }
            break;
          } catch (err) {
            // Only a rejected request with no emitted output is safe to replay.
            // Completed tools were already appended before this step and are never rerun.
            const replayable = !partialAssistantText && !this.overflowOutputStarted;
            // Oversized picture (2026-10-07): the provider named the budget; collapse
            // every image part over it to the shared note, then retry ONCE. Nothing
            // is retried unchanged — collapse must report a change. This is the
            // safety net behind enforceImageLimits (a wrong-high placeholder limit). WHY the
            // second mode: our patch count may disagree with the provider's (image-history.ts).
            // Third (2026-10-20): Anthropic's many-image edge cap — kept for the session,
            // pictures SHRUNK to it (fitImagesToLimits); else every later send failed.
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
            // Reply too large for the account or the window, and the provider says how large it can be: retry ONCE with that
            // cap (OpenRouter 402 "can only afford N"; "max_tokens too large"). A second refusal is the real error.
            // WHY the cap actually sent: a boosted step's refusal is judged against the boosted number, not the base cap.
            const capFix = replayable && !capRetried ? capRetryFor(err, this.requestedCap) : null;
            if (capFix) {
              capRetried = true;
              this.turnCapOverride = capFix.cap;
              log('INFO', 'HarnessSession', 'reply cap lowered after a provider refusal, retrying once', { sessionId: this.opts.sessionId, reason: capFix.reason, cap: capFix.cap });
              continue;
            }
            // Thinking rule 6 (self-heal): the provider refused the replayed thinking (bad signature, field not
            // allowed). Drop the thinking from history, remember the route, retry this step ONCE.
            if (replayable && !thinkingRetried && thinkingRefusal(err) && this.profile.providerType !== 'chatgpt') {
              const before = this.capture.revision;
              this.dropThinkingWhere(() => true);
              // Only a history that really held thinking counts: otherwise the error was about something else.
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
        // WHY the replayed part only (plan §5): the meter used to add the step's WHOLE output, thinking included, so a step
        // that thought 32,000 tokens and was cut off read as 22,823 + 32,000 = 54,823. The next request carries only what
        // was kept (context-meter.ts).
        lastOutputTokens = contextUsedAfterStep({ ...step.usage, reasoningReplayed: step.reasoningReplayed === true }) - step.usage.inputTokens;
        // Publish the same how-full number the turn-complete payload below
        // reports, one step at a time, so `contextUsedTokens` is readable
        // between turns (and mid-turn, stale by one step) instead of only
        // existing inside this closure. Guarded on inputTokens > 0 for the same
        // reason the emit site is: a provider that reports nothing must not
        // overwrite a real reading with a zero.
        if (lastInputTokens > 0) {
          this._contextUsedTokens = lastInputTokens + lastOutputTokens;
          this.usageAnchor = step.requestAnchor ? { ...step.requestAnchor, inputTokens: lastInputTokens } : null;
          if (!step.requestAnchor) this._contextUsedTokens = null; // fitted request: no valid prefix to project
        }

        // Accumulate this step's usage into the turn total.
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

        // WHY: after a silent step, retain measured counters but withdraw the
        // now-incomplete cost; never emit before a real provider measurement.
        // Pricing remains bound to the model at turn start, never a later swap.
        if (!this.opts.isSpecialistChild && !step.interrupted && (step.measuredUsage || this._currentUsageProgress)) {
          this.emitEvent('assistant-thinking', { usageProgress: {
            ...measuredTurnUsage,
            contextLength: turnContextLength ?? null,
            liveProgress: true,
            ...(step.measuredUsage && step.completeMeasuredUsage && step.measuredUsage.inputTokens > 0
              ? { contextUsedTokens: contextUsedAfterStep({ ...step.measuredUsage, reasoningTokens: step.usage.reasoningTokens, reasoningReplayed: step.reasoningReplayed === true }) } : {}),
            // Incomplete counters with a known rate are not an unpriced model.
            // Omit cost until all steps are measured; preserve null for truly
            // unpriced and free models, whose pricing state IS known.
            ...(!allStepsMeasured && !turnFree && turnPricing
              ? {} : { costUsd: turnFree || !allStepsMeasured ? null : shownCostUsd(costForUsage(measuredTurnUsage, turnPricing)) }),
            free: turnFree ?? false,
            ...(stepsWithProviderCost === stepsCounted ? { providerCostUsd: turnProviderCostUsd } : {}),
          } });
        }

        // v0 interrupt semantics: push the partial, emit user-interrupt, return.
        // (An interrupted turn NEVER completes as a normal turn-complete.)
        if (step.interrupted || this.interrupted || this.abort.signal.aborted) {
          // trim() gate: same emptiness class as stepHasText below — a
          // whitespace-only partial is no partial at all, and recording it
          // leaves a junk assistant message in history for every later turn.
          if (step.text && step.text.trim().length > 0) {
            this.history.push({ role: 'assistant', content: step.text });
            this.historyOrigins.push(this.capture.attemptOrigins(step.attempt, true));
            // Only the TEXT deltas: the pushed string is exactly their
            // concatenation, and this attempt's reasoning never completed.
            this.capture.acceptAttemptText(step.attempt);
            // WHY here and not at the next loop top: this text is now IN history.
            // The user-interrupt emit below can still throw (a transcript-event
            // listener is the host's own persistence wire), and send()'s catch
            // pushes whatever partial it still holds — a second copy of text the
            // model would then read back as an extra turn.
            partialAssistantText = '';
          } else {
            this.capture.abandonAttempt(step.attempt);   // nothing was pushed
          }
          this.emitEvent('user-interrupt', abandonedTurnUsage());
          return;
        }

        // ONE emptiness predicate for BOTH the history push and the retry gate
        // below. Whitespace-only text counts as empty for both: if the push
        // used truthiness while the retry used trim(), a '\n\n' step would be
        // pushed to history AND retried — the re-run's request would end in a
        // dangling whitespace assistant message (which Anthropic-shaped
        // endpoints reject with a 400), breaking the "history gained nothing"
        // invariant the retry rests on.
        const stepHasText = !!step.text && step.text.trim().length > 0;

        // Record the assistant message (text + any tool-call parts). Skip an
        // empty one (no real text and no calls) so we never push a content-less
        // turn.
        let assistantOriginIndex = -1;
        if (stepHasText || step.toolCalls.length > 0) {
          // WHY: the completed SDK response is the only faithful ordering and
          // metadata authority. Non-Responses models keep the established
          // flattened shape; SDK tool messages are never copied.
          // WHY keptAssistantMessage first: the step keeps its reasoning
          // (and the signatures the provider needs back); null falls through to today's flat text + calls.
          const response = step.responseMessages.length > 0
            ? step.responseMessages
            : [this.keptAssistantMessage(step, this.continuationKey(model)) ?? this.assistantMessage(step.text, step.toolCalls)];
          this.history.push(...response);
          // Multiple SDK messages cannot be matched to individual deltas without
          // a part-level correspondence. Fail closed for that response shape.
          assistantOriginIndex = this.historyOrigins.length;
          // WHY: SDK streams can emit reasoning that is absent from their final
          // response message. A resume at its UUID would begin before the actual
          // retained message; include reasoning only when the message kept it.
          const retainsReasoning = response.length === 1 && response[0].role === 'assistant' &&
            Array.isArray(response[0].content) && response[0].content.some(p => p.type === 'reasoning');
          const attemptOrigins = this.capture.attemptOrigins(step.attempt, !retainsReasoning);
          this.historyOrigins.push(...response.map(() => response.length === 1 && response[0].role === 'assistant'
            ? [...attemptOrigins] : null));
          this.capture.acceptAttempt(step.attempt);
          // WHY the clear lands HERE, not only at the next loop top: everything
          // between this push and that loop top can throw into send()'s catch —
          // the tool-use emits, a permission ask, the turn-complete emit, the
          // tool execution itself. The catch pushes whatever partial it still
          // holds, so a stale one re-pushes text that is already in history (and
          // already accepted). The loop-top reset stays: it also covers the
          // steer/compaction window and a step that pushed nothing.
          partialAssistantText = '';
        } else {
          // An empty step pushed nothing — whether it re-runs once (below) or
          // ends the turn, its deltas back no message and never become provenance.
          this.capture.abandonAttempt(step.attempt);
        }

        // Empty-step recovery (spec: docs/archive/specs/2026-08-21-empty-final-
        // step-turn-recovery-design.md). A degenerate step — no text, no tool
        // calls, yet an orderly finish — used to fall straight into the natural-
        // stop break below and end the turn as a silent 'end_turn', which the
        // user experiences as the assistant simply never answering (observed
        // 3x live, 2026-08-20/21). Re-run it ONCE silently: the push above
        // skipped an empty step, so HISTORY gained nothing and the re-run sends
        // the same conversation — modulo the loop top, which may drain pending
        // steers and run compaction first (deliberate: a steer posted during
        // the dead step should reach the retry, and it stays in history for the
        // next turn either way; tool-call/result pairing holds throughout).
        // A SECOND consecutive empty step ends the turn honestly instead.
        // Reasoning-only steps count as empty BY DECISION (StepResult carries
        // no reasoning; the user-visible outcome is identical to silence).
        const isEmptyStep =
          !step.interrupted &&
          step.toolCalls.length === 0 &&
          !stepHasText;
        // Gate on the "provider claims an orderly finish" shapes ONLY (single
        // list next to mapStopReason — see ORDERLY_EMPTY_FINISHES for why
        // 'tool-calls' is in and 'length'/'content-filter' are out). Without
        // this gate the retry would mask real stop reasons behind
        // 'empty_response'.
        const orderlyFinish = step.finishReason === undefined
          || ORDERLY_EMPTY_FINISHES.has(step.finishReason);
        if (isEmptyStep && orderlyFinish) {
          const background = await this.absorbBackgroundResults();
          if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
          // WHY (23 measured turns): the model started a background job or helper, said nothing and waited.
          // That is a normal quiet ending - the finished report starts the next turn - not a failed reply.
          if (!background && this.backgroundWorkRunning()) { stopReason = 'end_turn'; break; }
          consecutiveEmptySteps++;
          // WHY (Destin: "retries stop after two blank replies in a row"): this loop re-asks an empty reply exactly ONCE (count 1
          // below), so the second empty ends the turn: that rule is this code. The "costly attempt gets one retry" half lives in
          // withRetry (retry-cost.ts), where a retry ladder can actually spend.
          if (consecutiveEmptySteps === 1) {
            // WHY: a step that THOUGHT but wrote nothing gets told so before the plain retry (Hermes);
            // a bare retry sends the same request and tends to get the same silence.
            if ((step.reasoningText ?? '').trim() || step.reasoningSigned) {
              this.history.push(markAppGenerated({ role: 'user', content: THOUGHT_BUT_NO_ANSWER_TEXT })); this.historyOrigins.push(null); this.capture.mutated();
            }
            // Withdraw any preparing card the dead step left on screen — the
            // 'tool-calls' empty shape (announced call, dropped as malformed)
            // almost always put one up. The step re-runs INSIDE the same turn,
            // so endTurn's reaping never fires and the orphan would spin beside
            // the retry's own cards until the turn ends. (Same reason the
            // manual-Retry and stall-retry paths withdraw theirs; the
            // empty_response break below needs no withdrawal — the turn ends
            // there and endTurn reaps.)
            this.withdrawOrphanedPreparing(step.pendingPreparing);
            // A whitespace-only step still STREAMED its '\n  \n' — on screen and
            // into the store's open part. History skipped it, so erase it from
            // the other two places too (the same dropPart the manual Retry
            // uses). WHY: the retry usually reuses the same part id, so the
            // store would otherwise fold the whitespace into the retry's text
            // and a resumed session would see different bytes than the live one
            // did. Reasoning parts are NOT dropped — the user saw that thinking.
            if (step.textPartIds?.length) {
              this.emitEvent('assistant-thinking', { dropPart: { partIds: step.textPartIds } });
            }
            // One structured log line so the silent retry is diagnosable from
            // ~/.claude/desktop.log (console.error reaches nobody in a packaged
            // build) — deliberately NOT a transcript event (emit surface frozen).
            log('WARN', 'HarnessSession', 'empty step (no text, no tool calls) — retrying once', {
              sessionId: this.opts.sessionId, finishReason: step.finishReason ?? 'undefined',
            });
            continue turnLoop;
          }
          // WHY: second empty is a final boundary; new input (or a delivered report) re-arms recovery.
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
          // WHY truncation first: a delivered report also makes `background` true, and continuing on that alone
          // would skip the continue/split request for a reply cut off at the output limit (truncation-recovery.ts).
          // The report is already in history, so the continuation request carries both.
          if (absorbReadyMessage()) continue turnLoop;   // a ready human message still wins, as before
          if (step.finishReason === 'length') {
            const cut = await this.recoverTruncation(step, recovery, model);
            if (cut === 'continue') continue turnLoop;
            if (!background) {
              // thinking_exhausted is its own ending so the footer can say the plain truth (see AssistantTurnBubble).
              stopReason = cut; this.thinkingCutoffEnded = cut === 'thinking_exhausted';
              break;
            }
          }
          if (background) continue turnLoop;
          // Natural stop; mapStopReason handles truncated output as max_tokens.
          stopReason = mapStopReason(step.finishReason);
          break;
        }

        // Emit ALL of this step's tool-use events FIRST (one per call, in order),
        // THEN execute in order — so the persisted event stream mirrors the
        // STEP-GROUPED history we push below (assistant[text?, c1, c2] then
        // tool[r1, r2]). If we interleaved use→result→use→result instead,
        // rebuildHistory (pure event-adjacency, Task 10) would wrongly split a
        // multi-call step into assistant[c1]/tool[r1]/assistant[c2]/tool[r2] and
        // NO longer deep-equal live history — and a textless second call would be
        // indistinguishable from a new step. Renderer impact is benign: all tool
        // cards appear up front, results attach by toolUseId (CC's parallel-call
        // behavior). The frozen emit surface is untouched — same event types and
        // fields, only intra-step ordering changes.
        // ROADMAP L241: a step can hold BOTH a real tool call and an
        // announced-then-dropped one (a malformed second call). The empty-step
        // retry above is the only place that used to withdraw an orphan, and
        // endTurn's reaping only runs at turn end — so on this path the dead
        // "Preparing…" card span beside real tool execution for the rest of the
        // turn. Withdraw before the live cards go up, so the orphan never
        // shares the screen with them.
        this.withdrawOrphanedPreparing(step.pendingPreparing);

        for (const call of step.toolCalls) {
          // The call parts are already in the accepted assistant message above;
          // recording the event is what lets the store cite id/name/input from
          // the transcript rather than copying them into the manifest.
          const uuid = this.emitEvent('tool-use', { toolUseId: call.toolCallId, toolName: call.toolName, toolInput: call.input });
          this.capture.recordEvent(uuid);
          // Text/reasoning preceded tool-use in this same assistant message.
          if (assistantOriginIndex >= 0 && this.historyOrigins[assistantOriginIndex])
            this.historyOrigins[assistantOriginIndex]!.push(uuid);
        }

        // Execute tool calls in the model's order; collect their results for the next step.
        // A run of back-to-back CONCURRENT_SAFE_TOOLS calls is STARTED together the first
        // time the loop reaches it, then each result is awaited and handled at its own
        // index below exactly as a serial call was — so capping, image budgets, interrupt
        // back-fill and the persisted event order are all unchanged.
        const resultParts: any[] = [];
        const resultOrigins: string[] = [];
        const recordResult = (uuid: string): void => { this.capture.recordEvent(uuid); resultOrigins.push(uuid); };
        type Settled = { ok: true; value: Awaited<ReturnType<HarnessSession['runOneTool']>> } | { ok: false; error: unknown };
        const started = new Map<number, Promise<Settled>>();
        // WHY settle instead of reject: a later call in the run may fail while an earlier
        // one is still being awaited; a bare rejected promise would be "unhandled".
        const startTool = (call: ToolCall): Promise<Settled> =>
          this.runOneTool(call, recentCalls).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        // A started later sibling may have recorded its Read as "served" although its
        // result is about to be discarded (Stop, or a failed permission check). The model
        // never saw it, so forget served ranges rather than answer a repeat "unchanged".
        // WHY clear twice: Read does not stop on abort, so a sibling still running could record
        // its range again after the first clear. Clearing once more when they settle closes that,
        // without making Stop wait for them (a later extra clear only costs a real re-read).
        const forgetDiscardedReads = (from: number): void => {
          const later = [...started.entries()].filter(([j]) => j > from).map(([, p]) => p);
          if (later.length === 0) return;
          this.servedReads.clear();
          void Promise.allSettled(later).then(() => this.servedReads.clear());
        };
        for (let i = 0; i < step.toolCalls.length; i++) {
          const call = step.toolCalls[i];
          if (!started.has(i) && CONCURRENT_SAFE_TOOLS.has(call.toolName) && !this.interrupted && !this.abort.signal.aborted) {
            // runOneTool's doom-loop bookkeeping runs synchronously before its first
            // await, so starting the run in order keeps `recentCalls` in model order.
            // WHY a repeat ends the run: identical calls are what the doom-loop check
            // counts, and its ask is only resolved once the earlier call's ask closes.
            // Started together, a repeat would open a second "stuck?" card at once.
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
              // WHY (Destin, 2026-09-28 PR-review deck Q-5): show the new rules
              // ONCE, then let the model decide again — even on a small model
              // whose window only fits a shortened version. A shortened rule
              // ends with "Read <file> for the rest", so the model can fetch the
              // remainder itself. The earlier design refused the change outright
              // when rules could not fit, which silently ended the turn and left
              // small models unable to edit files in rule-heavy projects.
              supersedeToolGroup(step.toolCalls, i, resultParts, resultOrigins,
                data => this.emitEvent('tool-result', data), (rem, text) => this.toolResultPart(rem, text),
                uuid => this.capture.recordEvent(uuid), (parts, origins) => {
                  this.history.push({ role: 'tool', content: parts });
                  this.historyOrigins.push(origins);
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
              // Answer the call, never leave it dangling (unexpectedToolThrowResult's WHY).
              payload = unexpectedToolThrowResult(err, call.toolName, this.interrupted || !!this.abort?.signal.aborted);
              if (payload !== 'interrupted') log('ERROR', 'HarnessSession', 'a tool call threw outside its own error handling', { sessionId: this.opts.sessionId, toolName: call.toolName, error: String(err) });
            } else {
            // WHY: the assistant already announced every call. A failed permission
            // lookup is neither approval nor a human refusal; complete the accepted
            // group before the outer error path settles the turn.
            const failure = `Permission check failed: ${describeProviderError(err.cause)}`;
            const remaining = finalizeRemainingCalls(step.toolCalls, i,
              j => j === i ? failure : 'Not run: an earlier permission check failed.',
              (rem, text) => this.emitEvent('tool-result', {
                toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true,
              }), (rem, text) => this.toolResultPart(rem, text));
            for (const origin of remaining.origins) recordResult(origin);
            resultParts.push(...remaining.parts);
            this.history.push({ role: 'tool', content: resultParts });
            this.historyOrigins.push([...resultOrigins]);
            forgetDiscardedReads(i);
            throw err;
            }
          }
          if (payload === 'interrupted') {
            // WHY: uses were emitted up front; back-fill canceled results for
            // this and all unstarted siblings or the next send gets a provider 400.
            const canceled = finalizeRemainingCalls(step.toolCalls, i, () => CANCELED_TOOL_TEXT,
              (rem, text) => this.emitEvent('tool-result', { toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true }),
              (rem, text) => this.toolResultPart(rem, text));
            canceled.origins.forEach(recordResult);
            resultParts.push(...canceled.parts);
            forgetDiscardedReads(i);
            this.history.push({ role: 'tool', content: resultParts });
            this.historyOrigins.push([...resultOrigins]);
            this.emitEvent('user-interrupt', abandonedTurnUsage());
            return;
          }
          // WHY: a dismissed question ends the turn orderly with its real result
          // and not-run siblings; turn-complete reports usage and drains the queue.
          if ('kind' in payload) {
            const dismissed = finalizeRemainingCalls(step.toolCalls, i,
              j => j === i ? payload.payload.text : NOT_RUN_TOOL_TEXT,
              (rem, text) => this.emitEvent('tool-result', { toolUseId: rem.toolCallId, toolName: rem.toolName, toolResult: text, isError: true }),
              (rem, text) => this.toolResultPart(rem, text));
            dismissed.origins.forEach(recordResult);
            resultParts.push(...dismissed.parts);
            this.history.push({ role: 'tool', content: resultParts });
            this.historyOrigins.push([...resultOrigins]);
            stopReason = DISMISSED_STOP_REASON;
            break turnLoop;
          }
          // Turn the tool's promised image paths into deliverable parts, charging
          // the per-turn budget/dedupe and amending the text with a named note
          // for every skip (Task 5 — the driver never promises silently).
          // WHY the cap sits here (fault 1, 2026-11-08): this is the one point where the result is
          // not yet in history OR the transcript, so the model, the saved chat and a reopen all see
          // the same (cut) text, and the call/result pairing is untouched (same part, shorter text).
          // Room = what the next request can still hold below the compaction trigger, counting the
          // results already gathered for this step. A big window never bites in practice.
          const roomText = await this.capToolText(call.toolName, payload.text, resultParts);
          // WHY (2026-12-07 harness review): Read records a range as "served" before this
          // cap runs. When the cap cuts a Read, the model never got the whole range, yet a
          // repeat of the same Read answered "unchanged, you already have it" and the rest
          // of the file stayed out of reach until the next summary. Forget the file's
          // served ranges so a repeat really re-reads.
          if (call.toolName === 'Read' && roomText !== payload.text) {
            const fp = (call.input as { file_path?: unknown } | undefined)?.file_path;
            if (typeof fp === 'string') {
              const prefix = `${canonicalize(fp, this.opts.cwd)}|`;
              for (const key of [...this.servedReads.keys()]) if (key.startsWith(prefix)) this.servedReads.delete(key);
            }
          }
          const delivered = this.resolveToolImages({ ...payload, text: roomText }, imageBudget, call.toolCallId);
          // WHY: the tool-result event is also the visible persisted transcript,
          // so it carries exactly the (possibly room-capped) text the model got —
          // never a second, different trim here.
          recordResult(this.emitEvent('tool-result', {
            toolUseId: call.toolCallId, toolName: call.toolName,
            toolResult: delivered.text, isError: payload.isError ?? false,
            ...(payload.structuredPatch ? { structuredPatch: payload.structuredPatch } : {}),
            // Paths only — events carry no binary; resume re-reads (history-rebuild.ts).
            ...(delivered.images.length ? { images: delivered.images.map((i) => i.path) } : {}),
            // WHY persisted: reopen must name a prepared derivative by its ORIGINAL
            // basename too, and the cache path alone cannot say what that was.
            // Parallel to `images`, so only present beside it.
            ...(delivered.labels && delivered.images.length ? { imageLabels: delivered.labels } : {}),
          }));
          resultParts.push(this.toolResultPart(call, delivered.text, delivered.images));
        }
        this.history.push({ role: 'tool', content: resultParts });
        this.historyOrigins.push([...resultOrigins]);
        // Path-triggered content (M3 item 3): a project rule or a nested
        // AGENTS.md/CLAUDE.md governing a path this step just touched. Appended
        // AFTER the tool results so the model reads the rule alongside what it
        // just learned, and before it decides the next step.
        this.injectPathTriggers(step.toolCalls);
        await this.absorbBackgroundResults();
        if (this.interrupted || this.abort.signal.aborted) { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }

        // WHY (Destin, 2026-09-28 PR-review deck Q-1): a message sent mid-task is
        // read once the whole batch of actions the assistant already chose has
        // run — never by discarding planned actions — then it replans with it.
        if (this.interrupted || this.abort.signal.aborted || !absorbReadyMessage()) stepsSinceApproval++;
        // Budget gate — surfaces as a permission ASK, not a new
        // event. Allow resets the counter and continues; anything else ends the
        // turn with stopReason 'max_steps'; canceled is an interrupt.
        if (maxSteps !== undefined && stepsSinceApproval >= maxSteps) {
          const d = await this.opts.askUser?.({ sessionId: this.opts.sessionId, toolName: 'max_steps', toolInput: { steps: stepsSinceApproval }, denyListed: false });
          if (d?.behavior === 'canceled') { this.emitEvent('user-interrupt', abandonedTurnUsage()); return; }
          if (d?.behavior !== 'allow') { stopReason = 'max_steps'; break turnLoop; }
          stepsSinceApproval = 0;
        }
      }

      // Denominator is GENERATION time, not the turn's wall-clock. Falls back to
      // wall-clock only when no step ever produced output, where the ratio is 0
      // either way and the fallback just avoids dividing by zero.
      const seconds = Math.max((generationMs || (Date.now() - startedAt)) / 1000, 0.001);
      // Hoisted out of the emit below so the same number can be checked against
      // the provider's own before it ships.
      // `costUsd` here is OUR estimate (tier-aware, per request); the figure shown to the user prefers the provider's own
      // (shownCostUsd below). The self-check keeps comparing the estimate with the provider's number.
      const costUsd = turnFree ? null : costForSteps(turnStepUsages, turnUsage, turnPricing);
      // Published ONLY when every counted step reported one — see the counters'
      // declaration for why a partially-covered turn reports nothing.
      const providerCostUsd = stepsCounted > 0 && stepsWithProviderCost === stepsCounted
        ? turnProviderCostUsd
        : undefined;
      // Our arithmetic, checked against the only authority there is. This is a
      // DIAGNOSTIC line in ~/.claude/desktop.log and nothing else: a gap is a
      // bug for us to fix, not something to put in front of a user, so no
      // transcript event and no UI. `costDisagreement` returns null — never a
      // number — whenever there is nothing honest to compare (no provider
      // figure, no rate card of ours, or a bill too small for the ratio to
      // mean anything), so silence here is never a claim that the two agreed.
      // The message states only what was observed; it names no cause, because
      // none has been established (docs/error-message-standards.md).
      const costGap = costDisagreement(costUsd, providerCostUsd);
      if (costGap !== null && costGap > COST_DISAGREEMENT_THRESHOLD) {
        log('WARN', 'HarnessSession', 'our cost figure and the provider\u2019s own disagree for this turn', {
          sessionId: this.opts.sessionId,
          model: turnModelId,
          ourCostUsd: costUsd,
          providerCostUsd,
          relativeGap: Number(costGap.toFixed(4)),
        });
      }
      // ...and the same comparison across the whole session. The
      // per-turn line above localises a fault to ONE turn but is silent
      // forever on a cheap model, where a whole turn costs a third of the
      // floor; these sums cross the floor after a handful of turns, so a
      // systematic pricing error finally becomes visible. Only turns that had
      // BOTH figures are in either sum, so a session that mixed a reporting
      // provider with a silent one never puts part of a bill next to all of
      // our arithmetic. Same rules as above: diagnostic only, no UI, and the
      // message states what was observed without naming a cause.
      this.sessionCostTotals = addComparableTurn(this.sessionCostTotals, costUsd, providerCostUsd, turnModelId);
      const sessionCostGap = sessionCostDisagreement(this.sessionCostTotals);
      // Logged the first time the sums cross the threshold, and again only once
      // the gap has multiplied since the last line — see the field and
      // COST_GAP_RELOG_FACTOR for why neither "every turn" nor "once, ever" is
      // safe here.
      if (sessionCostGap !== null && sessionCostGap > COST_DISAGREEMENT_THRESHOLD
          && (this.lastLoggedSessionCostGap === null
              || sessionCostGap >= this.lastLoggedSessionCostGap * COST_GAP_RELOG_FACTOR)) {
        this.lastLoggedSessionCostGap = sessionCostGap;
        log('WARN', 'HarnessSession', 'our cost figures and the provider\u2019s own disagree across this session', {
          sessionId: this.opts.sessionId,
          // The LATEST turn's model, not "the model these totals are for": a
          // session can swap models mid-flight, so the sums may span several.
          modelOfLatestTurn: this.binding.modelId,
          comparableTurns: this.sessionCostTotals.turns,
          ourCostUsd: this.sessionCostTotals.ourUsd,
          providerCostUsd: this.sessionCostTotals.theirUsd,
          relativeGap: Number(sessionCostGap.toFixed(4)),
        });
      }
      // ...and once more PER MODEL, so a mis-priced cheap model is not hidden
      // behind a correctly-priced one that ran most of the session (the
      // dilution the session sum cannot see — `SessionCostTotals.byModel`).
      // Only once a SECOND model has entered the pair: on a single-model
      // session the per-model figures ARE the session figures, and the line
      // above already said it. Same ladder, kept per model, same
      // diagnostic-only posture.
      const multiModel = Object.keys(this.sessionCostTotals.byModel).length > 1;
      for (const { modelId, gap, totals } of multiModel ? modelCostDisagreements(this.sessionCostTotals) : []) {
        const last = this.lastLoggedModelCostGap.get(modelId);
        if (last !== undefined && gap < last * COST_GAP_RELOG_FACTOR) continue;
        this.lastLoggedModelCostGap.set(modelId, gap);
        log('WARN', 'HarnessSession', 'our cost figures and the provider’s own disagree for one of this session’s models', {
          sessionId: this.opts.sessionId,
          model: modelId,
          comparableTurns: totals.turns,
          ourCostUsd: totals.ourUsd,
          providerCostUsd: totals.theirUsd,
          relativeGap: Number(gap.toFixed(4)),
        });
      }
      usageReported = true;   // whatever happens after this, these tokens are reported
      this.emitEvent('turn-complete', {
        // The model that RAN this turn — snapshotted at turn start (see
        // turnModelId), so a swap that landed mid-stream is not credited here.
        model: turnModelId,
        stopReason,
        // Carry the session's REAL context window on the usage payload so
        // the renderer's StatusBar can compute context % without a separate IPC. It's
        // a session constant, but co-locating it with per-turn usage keeps the whole
        // native-chip payload on one existing event. null when unknown.
        usage: {
          ...turnUsage,
          // Thinking tokens, a subset of outputTokens (plan §5); absent when the provider reported none.
          ...(turnReasoningTokens > 0 ? { reasoningTokens: turnReasoningTokens } : {}),
          tokensPerSecond: Math.round(turnUsage.outputTokens / seconds),
          contextLength: turnContextLength ?? null,
          // How full the window actually is — NOT the same as turnUsage (see the
          // lastOutputTokens declaration). Falls back to a chars/4 estimate when
          // the provider reports nothing, so a server that ignores
          // stream_options still drives a roughly-right gauge instead of
          // reporting an empty window forever.
          contextUsedTokens: lastInputTokens > 0
            ? lastInputTokens + lastOutputTokens
            : this.estimateContextTokens(),
          // Priced HERE, where the model that ran this turn is known. A
          // mid-session swap re-resolves opts.pricing, so already-counted turns
          // keep the price they actually ran at.
          //
          // `free` WINS over any rate card: the two facts are
          // resolved from different sources — the provider type says free, the
          // catalog says the price — and nothing else stopped them
          // contradicting each other. A local-engine binding whose model id
          // happens to carry a published rate would otherwise ship
          // {"costUsd": 7, "free": true}: a turn billed $7 that also cost
          // nothing to run. Free means free; a bill is never stamped on it.
          // WHY the provider's figure when there is one (plan §5; opencode's usage module): it is what was actually billed
          // (routing, peak pricing, caching); our estimate is the fallback. providerCostUsd below still ships so the two compare.
          costUsd: shownCostUsd(costUsd),
          // Reported separately from costUsd because "free to run" and "no
          // published price" are different facts with different wording — see
          // the field comment in shared/types.ts. Defaults to false: never
          // claim a turn was free without having established it.
          free: turnFree ?? false,
          // Spread, so a turn the provider said nothing about carries no key at
          // all. A `providerCostUsd: 0` would read as "the provider agrees this
          // was free", which is the exact confusion pricing.ts exists to
          // prevent — and it would be wrong for every non-OpenRouter provider,
          // which is most of them.
          ...(providerCostUsd === undefined ? {} : { providerCostUsd }),
          ...(turnServedBy.length ? { servedBy: turnServedBy } : {}),
        },
      });
    } catch (err: any) {
      // Push in-flight partials; provider retries have already exhausted.
      // The attempt that produced this partial threw, so the loop never saw its
      // StepResult — this is the one acceptance decision made outside it.
      // trim(): the same emptiness rule as every other assistant push (and as
      // rebuildHistory), so a whitespace-only partial never becomes a blank
      // assistant message live that a resume would then not reproduce.
      if (partialAssistantText.trim()) {
        this.history.push({ role: 'assistant', content: partialAssistantText });
        this.historyOrigins.push(this.lastAttempt === undefined ? null : this.capture.attemptOrigins(this.lastAttempt, true));
        if (this.lastAttempt !== undefined) this.capture.acceptAttemptText(this.lastAttempt);
      } else if (this.lastAttempt !== undefined) {
        this.capture.abandonAttempt(this.lastAttempt);
      }
      // WHY: a permission callback's own AbortError is not proof the user stopped
      // the turn. Keep the tag until here while reporting its original detail.
      const failure = err instanceof PermissionCallbackFailure ? err.cause : err;
      if (this.interrupted || this.abort?.signal.aborted || (!(err instanceof PermissionCallbackFailure) && err?.name === 'AbortError')) {
        this.emitEvent('user-interrupt', abandonedTurnUsage());
      } else {
        // classifyProviderError keeps its sign-in/key codes; classifyFailure adds the rest.
        const sorted = logTurnFailure(this.opts.sessionId, failure); // WHY model-load first (card #333 round 3): classifyProviderError named the router's bare 500 by its HTTP-level
        // code, which hid the load classifier's own code (e.g. newer-engine) and so the card's specific line.
        const errorCode = sorted.kind === 'model-load' ? sorted.code : (classifyProviderError(failure) ?? (sorted.code !== 'unknown' ? sorted.code : undefined));
        this.emitEvent('session-error', { text: describeProviderError(failure), ...(errorCode ? { errorCode } : {}), errorKind: sorted.kind, ...abandonedTurnUsage() });
      }
    } finally {
      this._currentUsageProgress = null;
      this.abort = null;
    }
  }

  /** Consume ONE step's stream. Emits assistant-text / assistant-thinking deltas
   *  as they arrive, collects tool-calls + usage, and returns the step result.
   *  Throws on an 'error' stream part or a rejected result promise (→ withRetry).
   *  reportPartial receives the running assistant text so send()'s catch can push
   *  the in-flight partial if the step later throws. */
  private async consumeStep(
    model: LanguageModel,
    aiTools: Record<string, any>,
    reportPartial: (text: string) => void,
    registerRetraction: (retract: () => void) => void,
  ): Promise<StepResult> {
    // Attempt 0 stalls with nothing streamed → runStreamOnce returns
    // STALL_RETRY → we re-run. That AUTOMATIC retry is available once per step:
    // every attempt after the first passes isFirstAttempt=false, so a later
    // silent stall never re-runs behind the user's back. What it does instead
    // is decided by the park guard in armWatchdog, which parks when EITHER of
    // these is true:
    //   - this attempt streamed something before going quiet (sawFirstChunk) —
    //     Clock 2, and it does NOT matter whether the turn parked before; or
    //   - the turn has already parked once (turnEverParked), which is what
    //     stops a manually-retried step from dying on the first-byte clock.
    // Neither true → Clock 1 alone, and the turn still ends with the
    // "didn't begin responding" error.
    // The loop is no longer bounded at two iterations — a MANUAL Retry also
    // returns STALL_RETRY, and the user may press it as often as they like.
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.runStreamOnce(model, aiTools, reportPartial, attempt === 0, registerRetraction);
      if (outcome !== STALL_RETRY) return outcome;
      // Re-running after EITHER a silent stall (nothing streamed) or a manual
      // Retry (content streamed, then erased via dropPart): clear the on-screen
      // stall warning back to a plain "Thinking" heartbeat so the countdown
      // doesn't linger at 0 while the fresh stream spins up.
      this.emitEvent('assistant-thinking', {});
    }
  }

  /** Consume ONE stream attempt with an inactivity watchdog. Returns a normal
   *  StepResult, or the STALL_RETRY sentinel when the stream went silent past
   *  the countdown with nothing streamed on a first attempt (caller re-runs).
   *  Throws StreamStallError when a stall isn't safely retryable. */
  private async runStreamOnce(
    model: LanguageModel,
    aiTools: Record<string, any>,
    reportPartial: (text: string) => void,
    isFirstAttempt: boolean,
    registerRetraction: (retract: () => void) => void,
  ): Promise<StepResult | typeof STALL_RETRY> {
    // One capture attempt per stream attempt. Its delta uuids stay provisional
    // until the turn loop (or send()'s catch) says what became of the step.
    const attempt = this.capture.beginAttempt();
    this.lastAttempt = attempt;
    // The moving-front guard is reserved for an old rebuilt reopen after a
    // summary failed. Normal requests preserve the accepted prefix intact.
    let fittedHistory = this.legacyReopenFit && this.summaryInputCannotFit && this.failedCompactionRevision === this.capture.revision
      ? this.fitToContext(this.history) : this.history;
    // Kept by name: the Anthropic budget check below measures the window's room with the same figure.
    const estimatedInput = requestOccupancy({ history: fittedHistory, identity: this.requestSizingIdentity(),
        revision: this.capture.revision, fixedCost: this.requestFixedCost(), anchor: this.usageAnchor }).tokens;
    const requestPlan = planContextBudget({ assumedWindow: this.profile.assumedContextWindow, contextLength: this.opts.contextLength ?? null,
      fixedCost: this.requestFixedCost(), summaryOverhead: Math.ceil(summarizePrompt().length / APPROX_CHARS_PER_TOKEN),
      // WHY the override: a recovery retry asks for a bigger cap for THIS request only; planContextBudget
      // still clamps it to the room the window has left.
      // WHY min with turnCapOverride (review F2): a boosted cap the provider refused ("can only afford N") must not be resent.
      maxTokens: this.requestedCap,
      // WHY: the pre-request gate uses the provider's measured prefix when it
      // still matches this history. The sent reply cap must use that SAME
      // occupancy, not a lower chars/4 estimate that promises extra output.
      estimatedInput });
    // WHY a typed error (fault 5): it must reach the user as the same 'too-long' card (with Summarise)
    // as the engine's own refusal. The automatic summary was already tried by maybeCompact before this
    // request unless that exact history had already failed (failedCompactionRevision fence).
    if (requestPlan.replyCap <= 0)
      throw new ContextCannotFitError();
    const streamArgs: any = {
      model,
      system: this.systemText,
      // Wire adaptation runs on the FITTED view, per request, not once at push
      // time — this is what closes the mid-session model-swap leak: an image
      // pushed to history under a vision model is stripped here at build time
      // if the NEXT request targets a model that can't carry or can't see it,
      // rather than riding along stale from whenever it was written.
      messages: adaptForWire(fittedHistory, {
        nativeImageToolResults: this.profile.nativeImageToolResults,
        supportsVision: this.profile.supportsVision,
      }),
      // The same reserve fitToContext budgets for (contextBudget): on a known
      // window at most a quarter of it, so a reply can never overflow the
      // space the history was fitted to. Absent stays absent — the manifest
      // comment above explains why an uncapped request is its own hazard.
      maxOutputTokens: this.opts.harness.limits?.maxTokens === undefined && this.profile.outputCap === undefined ? undefined : requestPlan.replyCap,
      abortSignal: this.abort!.signal,
      // WHY 0 for EVERY provider (plan §4, 2026-12-18; Hermes sets max_retries=0 so its loop honours Retry-After): the
      // AI SDK retries a 5xx/429 twice on its own, below this file's ladder, so a failing provider was asked up to
      // 3 x (1 + 6) times, its Retry-After was ignored by the hidden copy, and the failed attempts' cost was invisible.
      // Retrying belongs in ONE place (withRetry). First found for the local engine (card #333 round 3): each request
      // makes the router try to load the model again, so a model the engine cannot read restarted the loading bar.
      maxRetries: 0,
      // Fix (2026-08-10 incident): streamText's DEFAULT onError is
      // `({ error }) => console.error(error)` — Node's console.error on a raw
      // Error/object prints its FULL shape (stack, statusCode, responseBody,
      // and responseHeaders — which can include a set-cookie value) as a
      // multi-line dump. That is exactly what the live roster run's CLI
      // printed to the console for an OpenRouter 402: dozens of lines where
      // one would do. describeProviderError() already extracts the real,
      // bounded, actionable detail from ANY error shape (see below) — reuse
      // it here so a stream failure logs ONE legible line instead of the
      // SDK's raw dump. Not silenced: the failure is still visible, and the
      // SAME error still reaches session-error via the 'error' case below.
      onError: ({ error }: { error: unknown }) => {
        console.error(`[harness] stream error: ${describeProviderError(error)}`);
      },
    };
    // Only pass tools when there are any — keeps the no-tools path byte-identical
    // to v0 (no tool plumbing reaches the SDK).
    if (Object.keys(aiTools).length > 0) streamArgs.tools = aiTools;
    // Recheck immediately before dispatch: one model serves every turn step,
    // while auth ownership can change between steps without rebuilding it.
    const chatGptBinding = openAIContinuationBinding(model);
    const dispatchBinding = this.continuationKey(model);
    if (dispatchBinding !== this.continuationBinding) {
      if (this.continuationBinding !== undefined) this.stripOpenAIContinuation();
      this.continuationBinding = dispatchBinding;
      fittedHistory = this.legacyReopenFit && this.summaryInputCannotFit && this.failedCompactionRevision === this.capture.revision
        ? this.fitToContext(this.history) : this.history;
      streamArgs.messages = adaptForWire(fittedHistory, {
        nativeImageToolResults: this.profile.nativeImageToolResults,
        supportsVision: this.profile.supportsVision,
      });
    }
    // A fitted/truncated request cannot anchor the *unfitted* accepted history.
    // A later request estimates afresh until it reports its own complete input.
    const requestAnchor = streamArgs.messages.length === this.history.length
      && streamArgs.messages.every((m: ModelMessage, i: number) => m === this.history[i])
      ? { history: [...this.history], revision: this.capture.revision,
          identity: this.requestSizingIdentity(), fixedCost: this.requestFixedCost() }
      : undefined;
    // Thinking (reasoning/): the chat's level, or this step's override. Auto sends no level but still
    // asks for summaries so thinking that already happens can be shown in the existing bubble.
    // WHY one override source: recovery's per-step options (thinking-off retry after a thinking-only cut-off)
    // win over the public field, and the reasoning layer maps 'off' per model — the lowest level where a model
    // cannot turn thinking off (Opus 5.5 answers 400 to "disabled").
    const stepOverride = this.stepOptions.stepEffortOverride;
    const reasoningOptions = await this.reasoningPolicy.optionsFor({ model, maxOutputTokens: streamArgs.maxOutputTokens, stepEffortOverride: stepOverride });
    if (Object.keys(reasoningOptions).length > 0) streamArgs.providerOptions = reasoningOptions;
    // WHY (independent review, 2026-12-21): for a budget-steered Claude the Anthropic SDK sends max_tokens = reply cap +
    // thinking budget. When that sum is more than the room the window has left, Anthropic refuses the request. Then the
    // reply cap gives up the budget's share, so the total is exactly the room. The room is the window minus the input
    // (planContextBudget's own sum), and never more than a figure the provider itself gave on an earlier refusal
    // (turnCapOverride: that figure is for max_tokens INCLUDING the budget). Second review: comparing the caps missed both
    // the retry after such a refusal and a room between the cap and cap + budget.
    // Never below half the cap: budgetFor keeps the budget to at most half of it, and the cap is never above the room.
    const anthropicBudget = (reasoningOptions as any)?.anthropic?.thinking?.budgetTokens;
    if (typeof anthropicBudget === 'number' && typeof streamArgs.maxOutputTokens === 'number') {
      const room = Math.min(requestPlan.contextLength - estimatedInput - requestPlan.margin, this.turnCapOverride ?? Infinity);
      if (streamArgs.maxOutputTokens + anthropicBudget > room) streamArgs.maxOutputTokens = Math.max(1, room - anthropicBudget);
    }
    // WHY no fallback "off" (review F5): with no facts about the model nothing says it CAN turn thinking off, and
    // Claude Opus 5.5 / Fable answer 400 to it. An unknown model's retry only gets the bigger cap (see recoverTruncation).
    const result = ai().streamText({ ...streamArgs, messages: encodeImagesForWire(streamArgs.messages) });  // WHY: base64 once per image, not per step in the SDK; streamArgs.messages stays Buffers for the anchor/token checks

    let assistantText = '';
    let reasoningText = '';
    // WHY sniffed from the stream's own metadata: only the provider knows whether the thinking is signed.
    let reasoningSigned = !!chatGptBinding;
    let outputChars = 0;
    const toolCalls: ToolCall[] = [];
    let interrupted = false;
    // Any delta/tool-call this attempt means a retry would DUPLICATE output, so
    // a later stall must fail rather than re-run.
    let emittedAny = false;

    // Consume the stream via an explicit iterator raced against the abort
    // signal. A plain `for await` blocks forever if the underlying provider
    // stream stops emitting without honoring the abort — racing guarantees
    // interrupt() always ends the turn (covers thrown-AbortError AND stream-hang).
    const iterator = (result.fullStream as AsyncIterable<any>)[Symbol.asyncIterator]();
    const abortSignal = this.abort!.signal;
    // WHY: keep a handle on the listener so the finally below can remove it. The
    // turn's abort signal is shared by every step, so without removal each step
    // (and each stall retry) left one more listener behind until the turn ended.
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<'aborted'>((resolve) => {
      if (abortSignal.aborted) resolve('aborted');
      else {
        onAbort = () => resolve('aborted');
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });

    // Inactivity watchdog, raced alongside each chunk read. Stage 1 (silence for
    // STALL_WARNING_MS) emits the stall-warning heartbeat that drives the UI
    // countdown; stage 2 (a further STALL_RETRY_COUNTDOWN_MS of silence) resolves
    // the race with 'stall'. Re-armed on every real chunk so it fires ONLY on a
    // genuinely silent stream — an actively-streaming reasoning model never trips it.
    const warnMs = this.opts.stallWarningMs ?? STALL_WARNING_MS;
    const countdownMs = this.opts.stallCountdownMs ?? STALL_RETRY_COUNTDOWN_MS;
    // PREFILL vs MID-STREAM: until the first chunk arrives the model is reading the
    // prompt, which on a local model legitimately takes minutes. Only once tokens
    // have started does a 60s gap mean something is actually wrong. A test that
    // pins its own stallWarningMs opts out of the scaling and keeps its exact timing.
    // Binary-aware: JSON.stringify on a Buffer is ~4-5 chars per BYTE, so an image
    // turn reported a ~700x inflated prompt-token count to the user.
    const promptTokens = messagesTokens(streamArgs.messages as ModelMessage[])
      + Math.ceil(this.systemText.length / APPROX_CHARS_PER_TOKEN);
    // How much of that is genuinely NEW work. llama.cpp reuses the cached prefix,
    // so a step that appends a 100 KB tool result only prefills the tool result —
    // reporting the whole context would wildly overstate the wait. A SHRINKING
    // total means compaction rewrote history, which invalidates the cached prefix,
    // so that step really is a full prefill again.
    const newTokens = this.lastStepPromptTokens > 0 && promptTokens >= this.lastStepPromptTokens
      ? promptTokens - this.lastStepPromptTokens
      : promptTokens;
    this.lastStepPromptTokens = promptTokens;
    // The BUDGET deliberately scales on the TOTAL, not the increment: cache reuse
    // is an optimistic assumption (a busy slot can evict it), and being generous
    // here only risks a late stall report, whereas being tight risks resurrecting
    // the false "model stopped responding" this whole change exists to kill.
    const firstChunkMs = this.opts.prefillWarningMs ?? this.opts.stallWarningMs ?? prefillBudgetMs(promptTokens);
    // Name what is actually being read, so the copy is true at any step. After a
    // tool call the new context IS the tool output — "your prompt" would be plain
    // wrong there (Destin, 2026-07-26).
    const lastMsg = (streamArgs.messages as ModelMessage[])[streamArgs.messages.length - 1];
    const source: 'prompt' | 'tool-output' = lastMsg?.role === 'tool' ? 'tool-output' : 'prompt';
    this.prefillSource = source;
    this.lastPrefillEmitAt = 0;   // fresh throttle window per step
    let sawFirstChunk = false;
    let firstChunkAt = 0;   // when generation actually began (see StepResult.generationMs)
    // For withRetry's "count a failed attempt's usage": billed only once the provider produced output. An error chunk
    // before any text or thinking is a refusal, not a generation, so it counts for nothing.
    this.attemptSpend = () => sawFirstChunk && outputChars > 0
      ? { inputTokens: promptTokens, outputTokens: Math.ceil(outputChars / APPROX_CHARS_PER_TOKEN) } : null;
    let warned = false;
    let parked = false;
    let stageTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveStall: (v: 'stall') => void;
    const stallPromise = new Promise<'stall'>((resolve) => { resolveStall = resolve; });
    // Manual-retry racer — a SEPARATE signal from abortSignal on purpose: abort
    // ends the whole turn, which is the opposite of what Retry means.
    let signalRetry!: () => void;
    const retryPromise = new Promise<'retry'>((resolve) => { signalRetry = () => resolve('retry'); });
    const armWatchdog = () => {
      clearTimeout(stageTimer);
      stageTimer = setTimeout(() => {
        warned = true;
        // willRetry: safe to silently re-run only when nothing COUNTABLE has
        // streamed (text, reasoning, or a completed tool call — see the
        // `!emittedAny` expression this mirrors) AND this is the first
        // attempt. Argument fragments deliberately don't count: a stall
        // mid-tool-arguments still qualifies even though real bytes arrived.
        // When false, the guard below decides what happens instead: a PARK
        // once a real chunk has arrived this attempt (sawFirstChunk) or the
        // turn has already parked once (turnEverParked) — otherwise (nothing
        // has arrived THIS attempt, and the turn never parked) the countdown
        // still ends the turn with a session-error.
        const willRetry = !emittedAny && isFirstAttempt;
        this.emitEvent('assistant-thinking', { stallWarning: { retryInMs: countdownMs, willRetry } });
        stageTimer = setTimeout(() => {
          // PARK — but ONLY when `!willRetry` (the auto-retry guard above
          // didn't already claim this stall) AND EITHER a real chunk has
          // arrived this attempt (sawFirstChunk) or the turn has already
          // parked once (turnEverParked: the user was shown the card and hit
          // Retry, so that retry must never die on its own even if it lands
          // back on a silent attempt). Note willRetry checks emittedAny, not
          // sawFirstChunk: a FIRST-attempt stall after nothing but tool-
          // argument fragments has sawFirstChunk===true (real bytes did
          // arrive) but still takes the auto-retry branch above instead of
          // parking here, because nothing COUNTABLE was emitted. Only once
          // willRetry is false — attempt 2+, or something countable already
          // streamed — does sawFirstChunk alone decide: real bytes THIS
          // attempt → park; a genuinely silent attempt (sawFirstChunk still
          // false) with a turn that never parked before stays OUT OF SCOPE
          // for this project: a model that never sent a first byte hasn't
          // "stalled" the way this feature means it, it just never began, so
          // the turn still ends with the "didn't begin responding" session-error.
          // Do NOT resolve the stall race for the park case: nothing is torn
          // down, the reader stays open, and a chunk arriving minutes later
          // still lands in the loop below and continues the turn. This
          // return IS the feature.
          //
          // EXCEPT for a specialist child (Fix, C1 whole-branch review,
          // 2026-08-16): a parked child has no UI to park INTO. wireChildLive
          // re-emits only SUBAGENT_DISPLAY_TYPES (tool-use/tool-result/
          // assistant-text) into the parent's view — the parked signal rides
          // `assistant-thinking`, which is filtered out, so a stalled child
          // shows no card, no red dot, no Retry, no Stop, just a spinning
          // Agent card forever. Worse: the child's send() never settles, so
          // the parent's Task tool call never returns, and nothing else caps
          // a specialist run — the parent hangs too, invisibly. Falling
          // through to the ordinary stall path below lets the child keep
          // throwing StreamStallError, which the parent's Task tool already
          // catches and reports as a failed run — the exact recovery this
          // branch removed for children. Surfacing the stalled card inside
          // the parent's own Agent card is a real feature; it is deliberately
          // not attempted here.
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
    // Tell the UI the model is READING, not hanging. Without this the user stares
    // at an idle spinner for minutes with nothing to distinguish it from a hang —
    // which is exactly what made the false stall so alarming. Gated on prompt size
    // so ordinary turns keep their existing event sequence exactly.
    // Gate on the NEW tokens: a step that adds almost nothing to a huge cached
    // context returns instantly and needs no explanation, however big the total.
    // AND on the provider: this whole affordance exists for local prefill, which
    // is a minutes-long silence on the user's own hardware. A hosted model
    // reaches first token in seconds and reports no progress to upgrade the
    // notice with, so on cloud it was pure noise in place of the ordinary
    // spinner (Destin, 2026-08-16). See CapabilityProfile.announcePrefill.
    if (this.profile.announcePrefill && newTokens >= PROMPT_PROCESSING_NOTICE_TOKENS) {
      this.emitEvent('assistant-thinking', {
        promptProcessing: { promptTokens: newTokens, budgetMs: firstChunkMs, source },
      });
    }
    armWatchdog();

    // Argument-generation progress, keyed by the provider's tool call id. Per
    // STEP, not per session: a retry re-enters this function with a fresh map.
    // Display-only — the card the renderer draws from this never reaches disk.
    const preparing = new Map<string, { toolName: string; chars: number; lastEmitAt: number }>();
    // Every streaming part id THIS attempt has written. A manual Retry hands
    // these to the renderer and the store so the abandoned text is removed
    // rather than appended to.
    const emittedPartIds = new Set<string>();
    const textPartIds = new Set<string>();
    // WHY: only the retry decision may erase an attempt. Register its LOCAL
    // output before consuming; an exhausted/non-transient error keeps its honest
    // partial, while a replay withdraws all four surfaces before the next request.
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
          // The abort won the race; swallow the pending read's late rejection and
          // release the underlying reader/socket (a provider that IGNORES the abort
          // would otherwise leak it until GC — the exact case this race exists for).
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          this.interrupted = true;
          interrupted = true;
          break;
        }
        if (chunk === 'retry') {
          // Manual Retry from the stalled card. Same teardown as the stall path
          // — the reader really is dead this time, the user said so.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          this.resolveRetry = null;
          retractAttempt();
          return STALL_RETRY;
        }
        if (chunk === 'stall') {
          // No chunk for the full warn+countdown window. Release the dead reader
          // (same teardown as the abort path), then retry-or-fail. Cancelling the
          // reader can reject the terminal promises with nothing awaiting them —
          // swallow so they don't surface as unhandled rejections.
          nextPromise.catch(() => {});
          iterator.return?.().catch(() => {});
          void Promise.resolve(result.usage).catch(() => {});
          void Promise.resolve(result.finishReason).catch(() => {});
          if (!emittedAny && isFirstAttempt) {
            retractAttempt();   // the re-run starts this step over
            return STALL_RETRY;
          }
          // Name the phase honestly: a model that never STARTED (prefill) has not
          // "stopped responding", and telling the user it did sends them chasing a
          // provider fault that isn't there.
          throw new StreamStallError(
            (sawFirstChunk ? warnMs : firstChunkMs) + countdownMs,
            sawFirstChunk ? 'streaming' : 'prefill',
            promptTokens,
          );
        }
        if (chunk.done) break;
        // A real chunk arrived → the model is past prefill, so every LATER gap is
        // judged by the strict mid-stream budget rather than the generous one.
        //
        // "Real" EXCLUDES the SDK's synthetic lifecycle parts. streamText emits
        // `start` about 8ms after the stream opens — before the provider has done
        // anything at all — and `start-step` likewise. Counting those flipped this
        // flag almost immediately, which abandoned the prefill budget on every
        // stream and left prompt processing judged by the strict 60s mid-stream
        // window. That is why the stall warning kept firing mid-prefill on a slow
        // local model even after the prefill budget was added (Destin, 2026-07-26):
        // the budget was never actually in force. Verified by logging fullStream
        // part timings against a mock that delays its first real part by 800ms.
        if (chunk.value?.type !== 'start' && chunk.value?.type !== 'start-step') {
          // Stamp the first REAL chunk: generation starts here. Everything before
          // it is prefill, and tok/s must not be diluted by it.
          if (!sawFirstChunk) firstChunkAt = Date.now();
          sawFirstChunk = true;
        }
        // A real chunk arrived → clear any shown warning/card and re-arm.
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
            // partId = the SDK's part id (fresh per streamText call). A tool-group
            // segment always separates consecutive text STEPS in the reducer, so a
            // repeated id across steps can't wrongly merge two bubbles.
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
            // assistant-thinking WITH data.text → the reducer's reasoning path;
            // payload-less would stay a heartbeat.
            emittedPartIds.add(part.id ?? 'reasoning-0');
            // Text-bearing thinking only: the payload-less heartbeats on this
            // same event type are display and are never even persisted.
            this.capture.recordAttemptEvent(
              attempt, this.emitEvent('assistant-thinking', { text: t, partId: part.id ?? 'reasoning-0' }), 'reasoning');
            break;
          }
          case 'tool-input-start': {
            // The model has begun COMPOSING a tool call — nothing has executed.
            // Emitted unthrottled on purpose: this is the event that makes the
            // card appear, and every ms of delay here is visible generic-spinner
            // time, which is the entire problem this exists to fix.
            //
            // NOTE the field names: on fullStream this part is
            // { id, toolName } (TextStreamToolInputStartPart) — NOT the
            // { toolCallId, ... } UIMessageChunk variant of the same name.
            // `id` is the same string the completed 'tool-call' below carries as
            // toolCallId, which is what lets the card transition IN PLACE.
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
            // Argument fragments. Counted for the card's liveness counter and
            // otherwise DISCARDED — the completed 'tool-call' part carries the
            // real parsed input, and buffering a second copy of a whole file
            // here would double the turn's peak memory for no gain.
            //
            // Deliberately does NOT set emittedAny: that flag gates whether a
            // stall may auto-retry, and flipping it here would disable the retry
            // for every turn whose stall lands mid-arguments. Nothing has
            // executed at that point, so re-running the step is exactly the safe
            // case the retry exists for.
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
            // input is the PARSED object here (streamText parses the raw JSON-string
            // args — verified ai@7 contract). Collected; executed by the loop.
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
            // The SDK can surface an interrupt as a clean 'abort' part (instead of
            // a thrown AbortError). Mark it so the loop emits user-interrupt.
            this.interrupted = true;
            interrupted = true;
            break;
          case 'error':
            this.overflowOutputStarted ||= emittedAny;
            // Fix (2026-08-10 Kimi K3 incident): a fullStream 'error' part's
            // `.error` is NOT guaranteed to be an Error instance — the AI SDK
            // hands back whatever the provider layer produced. The old
            // fallback, `new Error(String(part.error))`, threw every useful
            // field away: String() on a plain object always yields the
            // literal text '[object Object]', which is exactly what reached
            // the user as the session's ENTIRE error message that day — a
            // real OpenRouter 402 ("This request requires more credits...")
            // whose statusCode/message/data were already sitting on the
            // object, just never read before being stringified into oblivion.
            // Preserve them instead: copy the object's own fields onto a real
            // Error (so downstream code that expects `instanceof Error` still
            // works, e.g. withRetry's statusCode-based retry check) rather
            // than collapsing it to a string first. describeProviderError()
            // (send()'s catch, below) already knows how to read
            // statusCode/responseBody/data/message off ANY shape.
            throw part.error instanceof Error
              ? part.error
              : (part.error && typeof part.error === 'object'
                ? Object.assign(new Error(), part.error as object)
                : new Error(String(part.error)));
        }
      }
    } finally {
      // Always release the watchdog timers — on done/throw/return alike.
      clearTimeout(stageTimer);
      // WHY: this step is over, so its abort listener must not outlive it (see onAbort).
      if (onAbort) abortSignal.removeEventListener('abort', onAbort);
      // Stop late progress callbacks from re-arming a watchdog for a step that
      // has already ended (the tee outlives the iterator on an interrupt).
      this.rearmStallWatchdog = null;
      // A step that has ended can never be retried — drop the resolver so a
      // late click on a card the renderer has not torn down yet is a no-op.
      this.resolveRetry = null;
      // Fix (I3, whole-branch review 2026-08-16): `if (chunk.done) break;`
      // sits ABOVE the "a real chunk arrived → clear the card" block, so a
      // provider that closes the stream WHILE parked used to leave the red
      // card up (and the countdown label live) even though the turn keeps
      // going — reachable whenever the step had already emitted a complete
      // tool call before going silent (that sets emittedAny, which routes the
      // stall into a park instead of an auto-retry). Guaranteeing the
      // clearing heartbeat HERE, in the finally, covers every exit from a
      // parked state in one place (done/throw/interrupt alike) rather than
      // duplicating the same emit on each of them. A no-op when `parked` is
      // already false, which is every case except the one this fixes.
      if (parked) this.emitEvent('assistant-thinking', {});
    }

    if (interrupted || this.interrupted || abortSignal.aborted) {
      // Don't await usage/finishReason on the interrupt path — the stream was
      // torn down; those promises may never settle.
      // The CALLER decides this attempt's fate: an interrupt that pushed partial
      // text accepts its text uuids, one that pushed nothing abandons them.
      return { text: assistantText, toolCalls, responseMessages: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }, finishReason: undefined, interrupted: true, generationMs: firstChunkAt ? Date.now() - firstChunkAt : 0, pendingPreparing: [], attempt };
    }

    const usage = await result.usage;
    // Sibling promise of result.usage. Carries OpenRouter's own dollar figure
    // for THIS request when the provider reported one; undefined otherwise.
    const providerMetadata = await result.providerMetadata;
    const providerCostUsd = providerCostFromMetadata(providerMetadata);
    const servedBy = servedByFromMetadata(providerMetadata);
    const finishReason = await result.finishReason;
    const reasoningTokens = usage?.outputTokenDetails?.reasoningTokens;
    // Acceptance is fenced separately from dispatch. If auth ownership moved
    // while bytes were in flight, visible text remains but its old-generation
    // IDs/ciphertext/calls are never made eligible for a later request.
    const acceptanceBinding = this.continuationKey(model);
    const sdkResponseMessages = chatGptBinding && acceptanceBinding === dispatchBinding
      ? (await result.response).messages as ModelMessage[]
      : [];
    // WHY a second, unfiltered read for every other route: thinking rules 1-5 and the recovery helper's
    // carryableReasoning() need the step's reasoning blocks as the SDK returned them. A failed read means
    // "nothing to keep", never a failed step.
    let rawResponseMessages: ModelMessage[] = [];
    if (!chatGptBinding && acceptanceBinding === dispatchBinding) {
      try { rawResponseMessages = (await result.response).messages as ModelMessage[]; } catch { /* benign: a failed read only means this step keeps no thinking; the step itself already succeeded */ }
    }
    const responseMessages = openAIContinuationMessages(sdkResponseMessages, reasoningTokens);
    // Match reduced execution calls back to the adapter's completed SDK parts;
    // retaining this metadata on BOTH assistant calls and locally-owned results
    // is what lets the Responses converter reconstruct one wrapper group.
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
    // `preparing` entries are NOT deleted when their call completes (the card
    // transitions in place under the same id), so filter by completed
    // toolCalls to find the truly orphaned ones. Empty in the common case.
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
        // v7 LanguageModelUsage exposes cache tokens under inputTokenDetails;
        // llama.cpp's cache_n and OpenRouter's cache writes arrive as provider
        // metadata instead (cache-usage.ts).
        ...cacheTokens,
        ...(typeof reasoningTokens === 'number' && reasoningTokens > 0 ? { reasoningTokens } : {}),
      },
      // WHY both: ChatGPT's thinking rides responseMessages; every other model's kept thinking is taken from the
      // raw response (keptAssistantMessage). The meter counts thinking
      // only when it really goes back with the next request, so it has to see both paths.
      reasoningReplayed: carriesReasoning(responseMessages) || (this.keepsThinking() && carriesReasoning(rawResponseMessages ?? [])),
      ...(hasMeasuredUsage ? { measuredUsage: {
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        ...cacheTokens,
      } } : {}),
      completeMeasuredUsage: usage?.inputTokens != null && usage?.outputTokens != null,
      finishReason,
      interrupted: false,
      // Spread so a provider that reported nothing leaves the key ABSENT
      // rather than present-and-undefined — the turn accumulator counts
      // reporting steps, and "present but undefined" would muddy that.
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
    const adminVerdict = isBash ? adminCommandVerdict(subject) : null;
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
      : await permissionCallback(() => this.opts.decide?.(call.toolName, subject, { shellCwd: this.shellCwd ?? undefined, envChanged: this.shellEnv !== null && Object.keys(this.shellEnv).length > 0 }) ?? Promise.resolve<PermissionDecision>({ action: 'ask', denyListed: false }));
    // Ask first, websites: a site already approved in this chat (here, or by the parent
    // chat for a helper) turns the first-visit ask into an allow. Only an ASK is
    // softened: a deny rule the person set for the site still denies.
    const siteApproved = call.toolName === 'WebFetch' && typeof subject === 'string'
      && (this.approvedSites.has(subject) || (this.opts.parentApprovedSites?.().has(subject) ?? false));
    const configuredBase: PermissionDecision = siteApproved && decidedBase.action === 'ask' && !decidedBase.denyListed
      ? { action: 'allow', denyListed: false } : decidedBase;
    let skipUpfrontAdminPassword = isAdmin && (this.adminCommandsAllowed || configuredBase.passwordlessAdminAllowed === true);
    const configured = isAdmin ? applyAdminApproval(configuredBase, subject!, skipUpfrontAdminPassword) : configuredBase;
    const checkOtherFloors = isBash && (!isAdmin || skipUpfrontAdminPassword);
    const rmFloor = checkOtherFloors ? destructiveRmVerdict(subject!, bashCtx) : null;
    const secretFloor = checkOtherFloors && !rmFloor ? secretPathVerdict(subject!, bashCtx) : null;
    const floorStop: FloorStop | undefined = isAdmin && !skipUpfrontAdminPassword ? 'admin' : (rmFloor?.kind ?? secretFloor?.kind ?? protectedConfigStop(call.toolName, subject, this.opts.cwd, isBash, this.shellCwd ?? undefined)); // saved permissions/hooks always ask (tools/protected-config.ts)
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

  /** Backoff for TEMPORARY provider failures only (retryWaitMs). Layers on top of
   *  the SDK's own retry. Exhaustion rethrows → the session-error path. */
  private async withRetry<T>(fn: (registerRetraction: (retract: () => void) => void) => Promise<T>): Promise<T> {
    // WHY (Destin: a costly attempt gets one retry at most): once an attempt that streamed has cost >= $0.25, the NEXT attempt is the last.
    let lastChance = false;
    for (let attempt = 0; ; attempt++) {
      let retractAttempt: (() => void) | undefined;
      this.attemptSpend = null;   // a throw before the stream starts must not read the previous attempt's spend
      try {
        return await fn((retract) => { retractAttempt = retract; });
      } catch (err: any) {
        // WHY (plan §4): an attempt that streamed before it failed was billed. Its usage is estimated (a failed stream
        // reports none) and folded into the turn total, whether the retry that follows succeeds or the step finally fails.
        const spend = this.attemptSpend as (() => { inputTokens: number; outputTokens: number } | null) | null;   // (cast: TS narrows the field to null from the reset above)
        const spent = spend?.() ?? null; this.attemptSpend = null;
        if (spent) { this.failedAttemptUsage.inputTokens += spent.inputTokens; this.failedAttemptUsage.outputTokens += spent.outputTokens; }
        // A refused thinking level: learn the levels the route accepts and re-run the step once at the
        // nearest one (reasoning/session-policy.ts noteRejection; Hermes https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_recovery.py:659).
        if (!this.abort?.signal.aborted && this.reasoningPolicy.noteRejection(err)) { retractAttempt?.(); continue; }
        const waitMs = this.abort?.signal.aborted ? null : retryWaitMs(err, attempt, this.retryDelays);
        if (waitMs === null) throw err;
        // Free or local models and unpriced ones never count (cost null); a failed stream's spend is an estimate.
        if (lastChance) throw err;
        if (spent && !this.opts.free && attemptWasCostly(costForUsage({ ...spent, cacheReadTokens: 0, cacheCreationTokens: 0 }, this.opts.pricing))) lastChance = true;
        // WHY (card #236): a network failure is either a blip or the computer being offline. Ask the app's
        // own check BEFORE the retry ladder (about a minute of waiting): offline ends the turn at once with
        // the red "No internet" card, whose Try again is the existing continue-turn. Online (or a check
        // that cannot say) keeps today's behaviour exactly. Only on the first failure of a step.
        // (Not for a server on this machine or the local network: that failure is the server, not the internet.)
        if (attempt === 0 && classifyFailure(err).code === 'network' && !failedAgainstLocalServer(err, this.profile.providerType)
          && !(await (this.opts.checkInternet ?? realCheckInternet)().catch(() => true))) {
          throw new NoInternetError(err);
        }
        // WHY: retrying the whole step must first erase ONLY its failed attempt;
        // previously a late provider error left streamed text on disk and screen.
        retractAttempt?.();
        // Root only: a specialist child shows no thinking card (SUBAGENT_DISPLAY_TYPES).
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

  /** Manual Retry from the stalled card. Re-runs the PARKED step — it does not
   *  re-send the user's message, so every completed tool call and its result
   *  earlier in this turn stays exactly where it is.
   *
   *  Returns false when nothing is parked: the stream resumed between the click
   *  and this call, so the card is already gone and the click means nothing.
   *  That is the whole race guard — a parked step is either still listening
   *  (the resolver is live) or has moved on (the resolver is null). */
  retryStalledStep(): boolean {
    const resolve = this.resolveRetry;
    if (!resolve) return false;
    this.resolveRetry = null;
    resolve();
    return true;
  }

  /** Queue a mid-run course correction. Drains as a history-only
   *  user message at the top of the NEXT turn-loop iteration — never
   *  mid-step, so an in-flight tool call is never cut. Returns whether a
   *  turn is actually in flight to receive it (`this.abort !== null` is the
   *  turn-in-flight invariant — set in beginTurn, nulled in its finally);
   *  when false, nothing is queued and the caller should record a missed
   *  steer itself (there is no turn for drainUnappliedSteers to report it
   *  against). */
  postSteer(text: string): boolean {
    const inFlight = this.abort !== null;
    if (inFlight) this.pendingSteers.push(text);
    return inFlight;
  }

  /** Steers that were queued but never drained into history — posted during
   *  a turn's FINAL step, after the last iteration-boundary check already
   *  ran. Empties the queue. A later task (6) folds this into the
   *  delegation ledger's missedSteers so a postSteer that returned `true`
   *  is still honestly reported as un-applied when the turn ended first. */
  drainUnappliedSteers(): string[] {
    return this.pendingSteers.splice(0);
  }

  destroy(): void { this._currentUsageProgress = null; this.abort?.abort(); this.warmup.cancel(); this.removeAllListeners(); }
}
