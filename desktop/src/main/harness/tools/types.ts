// Shared contracts for the native tool framework. Every native tool
// implements NativeTool<A>; the driver owns validation + permission
// gating, and defineTool() (registry.ts) wraps execute with truncation + errors.
import type { z } from 'zod';
import type { StructuredPatchHunk, SpecialistRunView } from '../../../shared/types';
import type { CatalogModel, ModelBinding } from '../../../shared/provider-types';
import type { SpecialistDefinition } from '../specialists/registry';
import type { DelegatedModels } from '../specialists/delegated-models';
import type { ShellRegistry } from '../shell-registry';
import type { RunningCalls } from '../askpass/running-calls';
import type { AdminPasswordServiceLike } from '../admin-password-service';
import type { ImageLimits } from '../capability-profile';
import type { ImagePreparerLike } from '../image-prepare';

/** What the Task tool hands the host to run a specialist. Structural, like the rest
 *  of ToolServices: the tool never imports NativeSessionHost. */
export interface SpecialistSpawnOpts {
  specialist: SpecialistDefinition;
  // Already resolved by tools/task.ts. Absent: the child uses the parent's binding.
  binding?: ModelBinding;
  prompt: string;
  workDir: string;
  parentToolCallId: string;
  // spawnSpecialist binds this to the childId; the tool releases it in its `finally`.
  token: SpecialistReservation;
  // The parent's own short label for this task, recorded on the ledger.
  description: string;
  // The model this run launched on, from the same resolution as `binding`.
  model?: SpecialistRunView['model'];
}

/** Receipt from reserveSpecialist(). `childId` is filled by bindReservation(), so a
 *  reservation that never spawns still releases cleanly. */
export interface SpecialistReservation {
  parentId: string;
  writer: boolean;
  childId?: string;
}

/** Outcome of steering or interrupting a child by task_id. 'not-yours' covers both
 *  another parent's child and a nonexistent one, so it cannot probe for ids.
 *  `title`/`description` are the ledger's own fields. `agentType` on 'not-running'
 *  sizes the resume reservation's writer flag. */
export type SpecialistManageOutcome =
  | { status: 'ok'; title: string; description?: string }
  | { status: 'not-yours' }
  | { status: 'not-running'; agentType: string };

/** Outcome of resuming a child by task_id: 'ok' carries the report (foreground),
 *  'ok-background' only the launch ack. 'not-yours'/'still-running' are re-checks:
 *  two Task calls on one task_id in the same turn can race. */
export type SpecialistResumeOutcome =
  | { status: 'ok'; childId: string; report: string }
  | { status: 'ok-background'; childId: string; title: string }
  | { status: 'not-yours' }
  | { status: 'still-running' }
  /** The definition file changed since the child was spawned, so resuming would run
   *  tools the user never approved. A resume renders no consent card, so this is
   *  the only place to catch it; hiring again does go through a card. */
  | { status: 'definition-changed'; agentType: string };

interface LocalVision {
  /** 'ready' = the vision file is there; 'available' = published but not added; 'none' = none found. */
  state: 'ready' | 'available' | 'none';
  /** The vision file's size, for the button's own label. */
  bytes: number | null;
}

// Runtime services injected into tools that need process-level collaborators.
// Structural, so tests inject fakes and tools never import the implementations.
export interface ToolServices {
  /** For a model the app's own engine runs. Absent in tests and evals. */
  localVision?: (modelId: string) => Promise<LocalVision | null>;
  search?: { search(query: string, signal: AbortSignal): Promise<{ results: Array<{ title: string; url: string; snippet?: string }>; source: string }> };
  /** Keeps the content a Write or Edit is about to replace (artifacts/file-versions.ts). Never rejects.
   *  Desktop and the phone app; absent in tests and evals. */
  fileVersions?: {
    keep(absPath: string, before: Buffer, sessionId: string, reason?: 'deleted'): Promise<unknown>;
    /** Lists files a command deleted in the chat's files. False: they are not listed. */
    recordDeleted?(projectRoot: string, files: string[], sessionId: string): Promise<boolean>;
  };
  /** Picture preparation (image-prepare.ts), called before Read promises an
   *  over-limit image. Absent in tests; the reader's pixel gate still holds. */
  images?: ImagePreparerLike;
  /** Runs a Browser tool for this conversation. Desktop only; its presence
   *  attaches the Browser tools (session-tools.ts build()). */
  browser?: {
    callTool(sessionId: string, tool: string, args: unknown, opts: { signal?: AbortSignal; vision: boolean }): Promise<{ text: string; isError?: boolean; imagePath?: string }>;
  };
  /** Makes a picture, asking the user with the media card. Desktop only; its
   *  presence attaches the media tools (harness-session.ts syncMediaTools). */
  media?: {
    run(req: { sessionId: string; tool: 'make_picture' | 'make_sound' | 'make_video'; args: Record<string, unknown>; cwd: string; chatRowId?: string | null; signal?: AbortSignal }): Promise<{ text: string; isError?: boolean; mediaId?: string }>;
  };
  /** The page tools (ListPages, ReadPageData, UpdatePageData) for a chat in `cwd`; null where Pages are not offered.
   *  Its presence attaches them (session-tools.ts build()). */
  pages?: {
    server(cwd: string): import('../mcp/mcp-manager').ReadyServer | null;
  };
  /** Prints a page to PDF bytes. Computer only; its presence attaches MakeDocument (tools/make-document.ts). */
  documents?: {
    htmlToPdf(html: string, signal?: AbortSignal): Promise<Uint8Array>;
  };
  /** The Task tool's host callbacks. Slot and single-writer state are per parent,
   *  never host-global. Absent where the Task tool cannot be attached. */
  specialists?: {
    /** Reserve one of this parent's specialist slots and, for a writer, the
     *  single-writer lock, in ONE synchronous call (a split check-then-set lets
     *  parallel Task calls through). Every successful reservation needs exactly one
     *  release(). `max` on 'at-capacity' is the ceiling actually enforced. */
    /** Running or undelivered specialists and background commands; null when none. */
    listStatus(parentId: string): string | null;
    reserve(parentId: string, opts: { writer: boolean }):
      { ok: true; token: SpecialistReservation }
      | { ok: false; reason: 'at-capacity'; max: number }
      | { ok: false; reason: 'writer-busy' };
    release(token: SpecialistReservation): void;
    /** Spend one unit of the parent's lifetime spawn budget; false = exhausted, do
     *  not spawn. Never released: a runaway-loop backstop. */
    trySpendSpawnBudget(parentId: string): boolean;
    /** Create and run the child, returning its final report. */
    spawn(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; report: string }>;
    /** Resolves at launch, not completion: the report later arrives in the parent
     *  conversation as a synthetic user turn at an idle boundary. The detached
     *  chain then owns the release; only a rejected launch leaves it to the caller. */
    spawnBackground(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; title: string }>;
    /** Queue `text` for a running child's next loop boundary. With no turn in flight
     *  it still returns 'ok' and is recorded in missedSteers, which a later resume
     *  prepends to its brief. */
    steerSpecialist(parentId: string, childId: string, text: string): SpecialistManageOutcome;
    /** Abort one running child, as Stop does. Its own caller still releases the
     *  reservation; this releases nothing. */
    interruptSpecialist(parentId: string, childId: string): SpecialistManageOutcome;
    /** Resume a finished or interrupted child, rebuilt cold from its transcript.
     *  `opts.reservation` must be a fresh token from reserve(): a resume takes a
     *  slot and writer lock like a new spawn. */
    resumeSpecialist(parentId: string, opts: {
      childId: string;
      prompt: string;
      background?: boolean;
      parentToolCallId: string;
      reservation: SpecialistReservation;
    }): Promise<SpecialistResumeOutcome>;
  };
  /** Outside agents (tools/linked-agent.ts): the ones switched on, and a hand-off to one. Root chats only. */
  linkedAgents?: {
    enabled(): Array<{ id: string; name: string }>;
    run(req: { sessionId: string; agentId: string; prompt: string; cwd: string; toolCallId: string; signal: AbortSignal }): Promise<{ text: string; isError?: boolean }>;
  };
  /** The catalog fetch injected by ipc-handlers.ts; NativeSessionHost.toolWiring()
   *  merges it into `services.models`, which is what tools read. */
  modelCatalog?(): Promise<CatalogModel[] | null>;
  /** Delegated model tiers and per-hire override. `catalog` returns null when not
   *  loaded, treated as "id not found": never trust an unconfirmed override.
   *  Read by tools/task.ts and ModelSearch; may be absent. */
  models?: {
    designated: DelegatedModels;
    catalog(): Promise<CatalogModel[] | null>;
  };
}

/** What an earlier text Read served: verified byte identity, call and slice. */
export interface ServedRead {
  mtimeMs: number;
  /** Compare against freshly read, validated bytes before claiming unchanged. */
  fingerprint: string;
  callIndex: number;
  from: number;
  to: number;
}

export interface ToolContext {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  /** The session's current model: picks the provider an automatic tier matches,
   *  and is the binding for an explicit `model: "parent"`. */
  binding?: ModelBinding;
  /** This call's toolCallId: createChild's parentToolCallId, so child events sit
   *  under the right launch card. */
  toolCallId?: string;
  /** read-before-edit registry: canonical path → content fingerprint at last
   *  Read/Write/Edit (file-fingerprint.ts). Resets on resume. */
  readRegistry: Map<string, string>;
  /** Re-read dedupe, keyed `${canonical}|${offset}|${limit}`: an unchanged slice
   *  gets a short notice. The session must clear it wherever history is dropped or
   *  shrunk (resume, /clear, compaction): the notice claims the model still has it. */
  servedReads?: Map<string, ServedRead>;
  /** Test-only: shortens a tool's declared `caps.timeoutMs`; never adds one. */
  toolTimeoutMs?: number;
  /** Skills already loaded into this conversation, so a repeat call is answered
   *  "already loaded". Cleared with servedReads. */
  servedSkills?: Set<string>;
  /** 1-based count of dispatched tool calls, for Read's "N calls ago". */
  toolCallIndex?: number;
  /** Directory the next Bash call starts in; absent → `cwd`. */
  shellCwd?: string;
  /** Bash reports the post-command directory when it is inside `cwd`. */
  setShellCwd?(next: string): void;
  /** Vars captured by `persistent_env: true` Bash calls. By default every call gets
   *  a fresh env. The session owns the state. */
  shellEnv?: Record<string, string>;
  /** Merge newly captured vars (or drop unset ones). */
  setShellEnv?(next: Record<string, string>): void;
  /** per-session todo list (TodoWrite state) */
  todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm: string }>;
  /** Injected runtime services (e.g. WebSearch's SearchService). Absent for tools
   *  that need none; a tool depending on one must handle its absence as a config error. */
  services?: ToolServices;
  /** Whether the SESSION's current model can see images (profile.supportsVision).
   *  Optional so test/one-off contexts default to the conservative false. */
  supportsVision?: boolean;
  /** The model is one the app's own engine runs, so a missing vision file is something the person can look into. */
  localEngine?: boolean;
  /** That model's vision file as it is on disk now; asked only when a picture has to be refused. */
  localVision?: () => Promise<LocalVision | null>;
  /** toolOutputScale() of the session's context window: Read, Bash, Grep and Glob size their output
   *  limits by it. Absent → 1. */
  outputScale?: number;
  /** The session's picture limits (profile.imageLimits); Read prepares against them. Absent → prepare uses IMAGE_LIMITS_DEFAULT. */
  imageLimits?: ImageLimits;
  /** This session's background shell registry. Absent → Bash refuses
   *  run_in_background and a time limit still kills. */
  shells?: ShellRegistry;
  /** This session's one RunningCalls registry, shared with ctx.shells. Sudo is
   *  only verified against registered process ids; empty means sudo fails. */
  runningCalls?: RunningCalls;
  /** SUDO_ASKPASS and friends, only when the AskpassServer started (Linux). bash.ts
   *  applies them AFTER shellEnv, so a persisted var can never redirect them. */
  adminPasswordEnv?: Record<string, string>;
  /** bash.ts calls wipeUpfront on every call exit; a held up-front password must
   *  not outlive the call. The session calls askUpFront itself. */
  adminPasswordService?: Pick<AdminPasswordServiceLike, 'wipeUpfront'> & Partial<Pick<AdminPasswordServiceLike, 'takeRefusal'>>;
}

/** What a tool omitted from its own result, and how to see more.
 *
 *  Structured so the pipeline writes the advice and a tool cannot suggest a
 *  parameter it does not accept. */
export interface ResultBounds {
  /** Units actually represented in `text`. */
  shown: number;
  /** Units that exist. `null` = genuinely unknown, e.g. a walk that stopped early.
   *  Rendered as "at least N" — never as a number we did not measure. */
  total: number | null;
  // 'pages': Read on a PDF.
  unit: 'lines' | 'chars' | 'bytes' | 'files' | 'matches' | 'results' | 'pages';
  /** How to widen, in THIS tool's vocabulary: "| head -n 100", "offset=2390",
   *  "narrow the glob". The pipeline never supplies a default. */
  moreHint: string;
}

export interface ToolResultPayload {
  /** What the model sees (post-truncation). */
  text: string;
  isError?: boolean;
  /** Edit/Write attach jsdiff hunks so the existing diff card renders. */
  structuredPatch?: StructuredPatchHunk[];
  /** Rendered by defineTool; never hand-written into `text`. */
  bounds?: ResultBounds;
  /** Images this result delivers. The driver turns paths into content parts and
   *  notes any it skips, so a tool only lists files it has already stat'd. */
  images?: string[];
  /** Model-facing name per `images` entry (same order). Read sets the ORIGINAL basename for a prepared derivative. */
  imageLabels?: string[];
}

export interface NativeTool<A = any> {
  name: string;
  description: string;
  /** Description sent instead of `description` for 'simplified' profiles (small
   *  local models). */
  shortDescription?: string;
  inputSchema: z.ZodType<A>;
  /** An MCP server's own JSON Schema, sent to the model as is (converting to zod is
   *  lossy). `inputSchema` stays permissive; the server validates its arguments. */
  rawInputSchema?: Record<string, unknown>;
  /** Accepts a known slip before validation; the schema the model is shown stays as written. */
  normalizeInput?: (input: unknown) => unknown;
  /** The permission SUBJECT for rule matching: Bash → command string; file
   *  tools → the file path; undefined → tool-name-only matching. */
  permissionSubject(args: A): string | undefined;
  /** Interactive tools (AskUserQuestion) are routed by the DRIVER straight to
   *  askUser() — guards/decide are skipped (asking permission to ask a question
   *  is absurd) and execute() never runs. */
  interactive?: boolean;
  /** Every call asks the person, whatever the mode or a saved rule says (a deny still denies), and no "Always allow"
   *  is ever kept. */
  alwaysAsk?: boolean;
  /** Set on tools whose output comes from outside the machine (web, MCP): a non-error
   *  result is wrapped in <untrusted-content source="…">, since WebFetch/WebSearch
   *  need no permission and a page saying "run this" must read as data. */
  untrusted?: string;
  /** How to widen this tool's output. Static because the pipeline cap in defineTool
   *  can cut a result the tool itself did not bound. */
  moreHint?: string;
  /** Why this call is certain to be refused, or null. Asked only just before a permission card, so the person is
   *  never asked to approve something that then does nothing. `execute` still refuses for itself. */
  refuseBeforeAsking?(args: A, ctx: Pick<ToolContext, 'cwd' | 'readRegistry'>): Promise<string | null>;
  /** Capability-dependent description; undefined → `description`. A vision model
   *  not told it can read images never tries. */
  descriptionFor?(caps: { supportsVision: boolean }): string | undefined;
  /** Same, for the simplified presentation; undefined → `shortDescription`. */
  shortDescriptionFor?(caps: { supportsVision: boolean }): string | undefined;
  execute(args: A, ctx: ToolContext): Promise<ToolResultPayload>;
}
