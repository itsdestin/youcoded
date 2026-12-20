// ONE shape for "start a conversation", built in one place.
//
// WHY THIS FILE EXISTS (2026-09-10). Four surfaces call `session.create`: the
// welcome form, SessionStrip's form, the Resume Browser (via App's
// handleResumeSession) and the buddy floater's own form. Each hand-built the
// argument object, and each had to remember the same four conditionals:
//
//   · a native session must NOT carry a Claude alias (the harness uses
//     binding.modelId; session-manager's native branch ignores `model`), so
//     sending one makes the payload lie about what will run;
//   · `skipPermissions` is Claude-Code-only — a native session has no PTY and
//     no permission flow, so a true here is silently meaningless;
//   · `binding` is required for a fresh native session and meaningless for a
//     Claude one;
//   · `preset` (Assistant | Coder) is stamped at create, native only.
//
// The buddy form remembered NONE of them: it hardcoded `provider: 'claude'`,
// so ChatGPT and local models were unreachable from the floater and a saved
// non-Claude default was silently replaced with Claude Sonnet. That is the
// drift this module exists to make impossible — a caller now answers "which
// runtime, which model" and the conditionals are applied for it.
//
// Pinned by tests/session-create-args.test.ts.

/** Which engine runs the conversation. Mirrors RuntimeBinding's `Runtime`,
 *  restated here because this module is shared code and must not import from
 *  the renderer's component tree. */
export type SessionRuntime = 'claude' | 'native' | 'antigravity';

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
  /** Claude alias ('sonnet', 'opus[1m]', …). Dropped for a native session. */
  model?: string;
  /** Claude Code only. Forced false for a native session. */
  skipPermissions?: boolean;
  /** Native only. The provider/model pair the harness launches on. */
  binding?: SessionBinding | null;
  /** Native only. Harness preset id ('assistant' | 'coder'). */
  preset?: string;
  /** Set to resume a past conversation instead of starting a fresh one. */
  resumeSessionId?: string;
  /** Text to prefill (not send) in the message box of the new session — how
   *  Make a page opens a conversation with `/page-builder` ready to go. Main
   *  already carries it (session-manager.ts → SessionInfo.initialInput →
   *  InputBar); this is the typed builder catching up (Pages design review F5). */
  initialInput?: string;
  /** Antigravity only: agy's own thinking level (from its list). Dropped for the other engines. */
  effort?: string;
}

/** The exact object `window.claude.session.create` expects. */
export interface SessionCreateArgs {
  name: string;
  cwd: string;
  skipPermissions: boolean;
  provider: SessionRuntime;
  model?: string;
  binding?: SessionBinding;
  preset?: string;
  resumeSessionId?: string;
  initialInput?: string;
  effort?: string;
}

// WHY generic: callers that pass a literal runtime keep that literal in `provider`, so the claude/native-only handoff types still accept the
// result without a cast, and an 'antigravity' request cannot be handed to a handoff by accident.
export function buildSessionCreateArgs<R extends SessionRuntime>(req: SessionCreateRequest & { runtime: R }): SessionCreateArgs & { provider: R } {
  const native = req.runtime === 'native';
  // WHY a third arm: Antigravity (agy) is neither a Claude PTY nor the native harness. Like native it has no PTY and no Claude alias; its model
  // is agy's own id (picked from agy's list), and it has no skip-permissions flag, binding or preset.
  const agy = req.runtime === 'antigravity';
  return {
    name: req.name,
    cwd: req.cwd,
    // Native has no PTY permission flow — never send a true it cannot honour.
    skipPermissions: native || agy ? false : (req.skipPermissions ?? false),
    provider: req.runtime as R,
    // A Claude alias is meaningless for a native session; omit it rather than
    // letting a value left over from an earlier Claude pick ride along.
    // WHY agy keeps `model`: for Antigravity it is agy's OWN model family id (from its own list), never a Claude alias; the forms pass only that
    // (missing = agy's default). Main hands it to agy as the chat's model.
    model: native ? undefined : req.model,
    binding: native ? (req.binding ?? undefined) : undefined,
    preset: native ? req.preset : undefined,
    resumeSessionId: req.resumeSessionId,
    ...(req.initialInput !== undefined ? { initialInput: req.initialInput } : {}),
    // WHY agy only (review fix): the level picked on an unopened Antigravity chat rides to its resume; a level means nothing to the others.
    ...(agy && req.effort ? { effort: req.effort } : {}),
  };
}
