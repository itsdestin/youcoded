// ONE shape for "start a conversation": every screen that calls `session.create` builds it here, so the per-engine
// rules (which fields a native or Antigravity session may carry) are applied once.
// Pinned by tests/session-create-args.test.ts.

/** Which engine runs the conversation. Mirrors RuntimeBinding's `Runtime`,
 *  restated here because this module is shared code and must not import from
 *  the renderer's component tree. */
export type SessionRuntime = 'claude' | 'native' | 'antigravity' | 'shell';

/** A native provider/model pair. Mirrors RuntimeBinding's `Binding`. */
interface SessionBinding {
  providerId: string;
  modelId: string;
}

export interface SessionCreateRequest {
  /** Placeholder title. Fresh creates use 'New Session'; resumes MUST use the
   *  RESUMING_* constants from shared/session-title.ts so main's title feeder
   *  can recognise them as placeholders and still auto-title the session. */
  name: string;
  cwd: string;
  runtime: SessionRuntime;
  /** Claude alias ('sonnet', 'opus[1m]', …). Dropped for a native session. A terminal has no model: here it is the
   *  id of the program it starts with (none = a plain terminal). */
  model?: string;
  /** Claude Code only. Forced false for a native session. */
  skipPermissions?: boolean;
  /** Resume only: the person set the Skip permissions switch for this resume (main/carried-start.ts). */
  skipPermissionsChosen?: boolean;
  /** Native only. The provider/model pair the harness launches on. */
  binding?: SessionBinding | null;
  /** Native only. Harness preset id ('assistant', 'coder' or one of the person's own). */
  preset?: string;
  /** Set to resume a past conversation instead of starting a fresh one. */
  resumeSessionId?: string;
  /** Text to prefill (not send) in the new session's message box (Make a page). */
  initialInput?: string;
  /** Antigravity only: agy's own thinking level (from its list). Dropped for the other engines. */
  effort?: string;
  /** The page this chat is the assistant for (pages-finish step 3): main gives the chat the page's opening
   *  note and remembers it as that page's, and windows add it without switching to it. */
  pageId?: string;
}

/** The exact object `window.claude.session.create` expects. */
export interface SessionCreateArgs {
  name: string;
  cwd: string;
  skipPermissions: boolean;
  skipPermissionsChosen?: boolean;
  provider: SessionRuntime;
  model?: string;
  binding?: SessionBinding;
  preset?: string;
  resumeSessionId?: string;
  initialInput?: string;
  effort?: string;
  /** Terminal only. */
  startWith?: string;
  /** The page this chat is the assistant for (pages-finish step 3). */
  pageId?: string;
}

// Generic so a literal runtime stays literal in `provider` and the handoff types accept it without a cast.
export function buildSessionCreateArgs<R extends SessionRuntime>(req: SessionCreateRequest & { runtime: R }): SessionCreateArgs & { provider: R } {
  // A plain terminal has no assistant, so none of an assistant's settings go with it.
  if (req.runtime === 'shell') {
    return { name: req.name, cwd: req.cwd, skipPermissions: false, provider: req.runtime as R, ...(req.model ? { startWith: req.model } : {}) };
  }
  const native = req.runtime === 'native';
  // Antigravity has no PTY, Claude alias, skip-permissions flag, binding or preset; its model is agy's own id.
  const agy = req.runtime === 'antigravity';
  return {
    name: req.name,
    cwd: req.cwd,
    // Native has no PTY permission flow — never send a true it cannot honour.
    skipPermissions: native || agy ? false : (req.skipPermissions ?? false),
    provider: req.runtime as R,
    // A Claude alias is meaningless for a native session. For Antigravity `model` is agy's OWN family id (missing =
    // agy's default).
    model: native ? undefined : req.model,
    binding: native ? (req.binding ?? undefined) : undefined,
    preset: native ? req.preset : undefined,
    resumeSessionId: req.resumeSessionId,
    // WHY omitted unless true: a default must reach main as "not chosen", so a reopened chat keeps its own mode.
    ...(req.skipPermissionsChosen && !native ? { skipPermissionsChosen: true } : {}),
    ...(req.initialInput !== undefined ? { initialInput: req.initialInput } : {}),
    // The level picked on an unopened Antigravity chat rides to its resume.
    ...(agy && req.effort ? { effort: req.effort } : {}),
    ...(req.pageId ? { pageId: req.pageId } : {}),
  };
}
