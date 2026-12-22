// Central router for slash commands typed into chat or selected from the
// command drawer. Both entry points (InputBar.sendMessage and the drawer's
// onSelect) route through here so command behavior stays consistent and
// we don't need to duplicate interception logic.
//
// Return shape:
//   { handled: false }                           — not a recognized slash command; caller sends to PTY as normal
//   { handled: true }                            — fully intercepted; caller does nothing further
//   { handled: true, alsoSendToPty: string }     — intercepted, but caller should still forward the given text to PTY
//                                                  (used by /clear and /compact where Claude Code's own state must also change)
//
// Escape hatch: leading backslash (e.g. "\/clear") strips the backslash and
// returns { handled: false } so power users can bypass native handling.

// WHY: `CopyPickerOption` dropped from this import — the dispatcher routes
// commands but never inspects picker options (CopyPicker.tsx and
// extract-copy-blocks.ts still use the type). Found in the 2026-08-06 sweep.
import type { ChatAction, TimelineEntry, UsageSnapshot, SessionChatState } from './chat-types';
import { buildCopyPayload } from '../utils/extract-copy-blocks';
import { copyText } from '../components/context-menu/clipboard';
import { claudeAliasForModelId, type ClaudeAlias } from '../../shared/model-ids';
import { getCapabilities } from '../platform';
import { reportFailure } from '../utils/report-failure';
import { refusedWhileDisconnected } from './not-connected';
import { attachmentsLeftOut, NO_REPLY_TO_COPY } from '../utils/notice-words';

/** The host keeps a record and draws the shared lines itself (one-core R5-4a): this screen must not draw them as well. */
const hostDraws = (): boolean => getCapabilities().sessionRecord;

export type ViewMode = 'chat' | 'terminal';

export interface DispatcherCallbacks {
  /** Open the ResumeBrowser modal (handles /resume). */
  onResumeCommand?: () => void;
  /**
   * Snapshot current session stats for /cost and /usage. App.tsx wires this
   * from statusData (sessionStatsMap + usage + contextMap) since the dispatcher
   * is called from InputBar and doesn't own that state.
   * Returns null if no data yet (e.g., status line hook hasn't fired).
   */
  getUsageSnapshot?: (sessionId: string) => UsageSnapshot | null;
  /** Open Preferences popup (/config in chat view). */
  onOpenPreferences?: () => void;
  /** Show a transient toast (e.g. "Attachments were left out of /clear."). */
  onToast?: (message: string) => void;
  /** Read-access to a session's full chat state — used by /copy to walk assistant turns. */
  getSessionState?: (sessionId: string) => SessionChatState | undefined;
  /** Open the ModelPickerPopup — used by bare /model, /fast, /effort. */
  onOpenModelPicker?: () => void;
  /**
   * Typed `/model <alias>` — App.tsx owns the session model state, so this
   * asks it to run the SAME guarded-PTY-send + optimistic-pill-update flow
   * Shift+Space and the picker already use, rather than duplicating it here.
   * Returns 'ineligible' for a session /model can't act on (native/shell —
   * the dispatcher falls back to today's plain-text passthrough for those,
   * unchanged), 'blocked' when the send was refused (a prompt is pending —
   * App.tsx already toasted), or 'sent' once the PTY write actually happened.
   */
  onModelSwitchCommand?: (alias: ClaudeAlias) => 'sent' | 'blocked' | 'ineligible';
}

export interface DispatcherInput {
  raw: string;                       // The pristine message text (pre-attachment merge)
  sessionId: string | null;
  view: ViewMode;
  files: { path: string; name: string; isImage: boolean }[];
  dispatch: React.Dispatch<ChatAction>;
  timeline: TimelineEntry[];         // Current session timeline, for commands that need history
  callbacks: DispatcherCallbacks;
  /** Caller-supplied: this session's UI effects are driven by the RUNTIME, not
   *  optimistically here. Set for native sessions, whose /clear is a durable
   *  context barrier — the harness echoes a `context-clear` event that clears the
   *  timeline once the barrier actually lands.
   *
   *  WHY it matters: CLEAR_TIMELINE is irreversible in practice. `seenUuids`
   *  survives it, so a transcript replay after a clear is deduped away to
   *  nothing — there is no restoring a timeline cleared in error. Clearing
   *  optimistically and then having the runtime REFUSE (a turn is in flight)
   *  would leave an empty-looking conversation the model still fully remembers.
   *  This is data the caller knows, not a provider branch inside the dispatcher. */
  deferUiEffectsToRuntime?: boolean;
}

/** A command that has a REAL native-runtime implementation, named so callers can
 *  route it to the harness instead of a PTY that doesn't exist. The dispatcher
 *  stays provider-agnostic on purpose — it names the intent, and the caller (who
 *  is the one that knows the session's provider) picks the transport. */
export type NativeSlashAction =
  | { kind: 'compact'; focus?: string }
  | { kind: 'clear' }
  /** M3 item 1. `skill` is the command word; `args` is whatever followed it, so a
   *  skill can act on what the user typed rather than only on its own body. */
  | { kind: 'invoke-skill'; skill: string; args?: string };

/** `nativeAction` rides BOTH branches on purpose.
 *
 *  A recognized command (/compact, /clear) is handled:true and names its action.
 *  An UNRECOGNIZED slash command is handled:false — so a Claude Code session
 *  forwards it to the PTY exactly as before — while still naming an invoke-skill
 *  intent for a native session, whose harness owns the skill catalog and can
 *  resolve it. That keeps the dispatcher provider-agnostic (it names intent; the
 *  caller, who knows the provider, picks the transport) and avoids plumbing the
 *  installed-skill list into two renderer components that have no other use for it. */
export type DispatcherResult =
  | { handled: false; rewritten?: string; nativeAction?: NativeSlashAction }
  | { handled: true; alsoSendToPty?: string; nativeAction?: NativeSlashAction };

/** The bare commands this screen carries out by itself (a picker, a card, a copy), so they work while disconnected. Checked against the
 *  dispatcher below by tests/compact-clear-offline.test.tsx. */
const SCREEN_ONLY: ReadonlySet<string> = new Set(['/model', '/fast', '/effort', '/copy', '/resume', '/config', '/settings', '/cost', '/usage']);
/** WHY the figures: /cost and /usage draw a card only when there are figures. With none yet (a brand-new Claude Code chat) they go on to
 *  Claude Code, which needs the connection. `hasFigures` is asked only for those two. */
export const runsWithoutConnection = (raw: string, hasFigures: () => boolean = () => true): boolean => {
  const command = raw.trim().toLowerCase();
  return SCREEN_ONLY.has(command) && (!USAGE_CARD.has(command) || hasFigures());
};
const USAGE_CARD: ReadonlySet<string> = new Set(['/cost', '/usage']);

/**
 * Route a slash command through the central dispatcher.
 *
 * Commands implemented in Day 1: /resume (migrated from InputBar's inline check).
 * Additional commands (/clear, /compact, /config, /copy, /cost, /fast, /effort)
 * land in subsequent days.
 */
export function dispatchSlashCommand(input: DispatcherInput): DispatcherResult {
  const trimmed = input.raw.trim();

  // Escape hatch: leading backslash on a slash command strips the backslash
  // and passes through untouched. e.g. "\/clear" becomes "/clear" sent raw to PTY.
  if (trimmed.startsWith('\\/')) {
    return { handled: false, rewritten: trimmed.slice(1) };
  }

  // Not a slash command — fast path.
  if (!trimmed.startsWith('/')) {
    return { handled: false };
  }

  // Split into command + args. Normalize command to lowercase; args preserve casing.
  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1);

  // An absolute filepath is not a command. Pasting `/home/destin/notes.md` to
  // ask about a file used to parse `/home` as the command word, fall through to
  // the /skill-name branch below, and get claimed by the native route as
  // consumed — so the user got a "skill not found" toast AND lost their input
  // (Destin, 2026-08-10). Claude Code sessions never showed it: they reach
  // `passthrough` and send the path as ordinary text, which is the behaviour
  // this restores for native.
  //
  // The test is the COMMAND WORD only, so a path passed as an ARGUMENT still
  // works (`/theme-builder /home/destin/wallpaper.png`). A second '/' is a safe
  // discriminator: no command or skill id contains one — the app's two
  // inventories (cc-builtin-commands.ts, youcoded-commands.ts) hold 30 names
  // with no slash, and skill ids namespace with ':' (plugin:skill).
  // Guard: tests/slash-command-dispatcher-filepath.test.ts.
  if (cmd.includes('/', 1)) {
    return { handled: false };
  }

  switch (cmd) {
    case '/compact': {
      // Claude Code handles the actual API-powered summarization. Our job is
      // to make it visible: show a spinner card the moment the user types it,
      // and a "Compacted · freed X tokens" marker when done. Completion is
      // detected from the compact summary in the transcript.
      if (!input.sessionId) return { handled: false };
      // WHY here: the context window, the command list and skills all come through this function, so one check covers them for every kind of chat.
      if (refusedWhileDisconnected()) return { handled: true };
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/compact'));
      }
      // Snapshot current context tokens so COMPACTION_COMPLETE can show a diff.
      // null is fine — marker falls back to "Conversation compacted" with no number.
      const snapshot = input.callbacks.getUsageSnapshot?.(input.sessionId) ?? null;
      // WHY not here when the host keeps a record (one-core R5-4a): the computer says a compaction began (it sees the /compact written to the terminal,
      // or the native host starts one) and EVERY screen draws the spinner from that, so the screen you did not type it on shows it too and nothing is drawn twice.
      // Only the Android app's own runtime, which has no such record, still draws it from here.
      if (!hostDraws()) input.dispatch({
        type: 'COMPACTION_PENDING',
        sessionId: input.sessionId,
        cardId: `compact-${Date.now()}`,
        beforeContextTokens: snapshot?.contextTokens ?? null,
        // Native: runNativeSlashAction ends the spinner from the call's answer.
        ...(input.deferUiEffectsToRuntime ? { awaitsResult: true } : {}),
      });
      // Forward original command (with any optional focus args) to PTY.
      // Claude Code parses /compact [instructions] itself. A native session has
      // no PTY — `nativeAction` tells the caller to drive the harness's own
      // two-stage compaction instead. Both are returned; the caller picks by
      // provider, so this stays a pure function of the input text.
      return { handled: true, alsoSendToPty: `/compact${args ? ' ' + args : ''}\r`, nativeAction: { kind: 'compact', ...(args.trim() ? { focus: args.trim() } : {}) } };
    }

    case '/clear':
    case '/reset':
    case '/new': {
      // Clears visible timeline immediately AND forwards /clear to PTY so Claude
      // Code's own context resets. The two paths are independent — if the PTY
      // write fails, the UI is still cleared (matches user intent).
      //
      // Attachments are incompatible with /clear (contradictory intent) — we
      // warn the user but proceed with the clear since that's the dominant intent.
      if (!input.sessionId) return { handled: false };
      if (refusedWhileDisconnected()) return { handled: true }; // as /compact above
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/clear'));
      }
      // See deferUiEffectsToRuntime: for a runtime-driven session the clear is
      // applied when the durable barrier echoes back, not before.
      // A Claude Code /clear is drawn from the computer's record too (its SessionStart hook says `clear`), for the same reason as /compact above.
      if (!input.deferUiEffectsToRuntime && !hostDraws()) {
        input.dispatch({
          type: 'CLEAR_TIMELINE',
          sessionId: input.sessionId,
          markerId: `clear-${Date.now()}`,
          timestamp: Date.now(),
        });
      }
      // Native sessions have no PTY. `clear` drives the harness's context
      // BARRIER instead: the append-only log keeps every line, but the model
      // stops seeing anything before the marker.
      return { handled: true, alsoSendToPty: '/clear\r', nativeAction: { kind: 'clear' } };
    }

    case '/model':
    case '/fast':
    case '/effort': {
      // Bare commands (no args) open the unified ModelPickerPopup. With args,
      // Claude Code applies these itself — but ALL THREE are commands Claude
      // Code answers locally, without ever calling the model. Sending them
      // down the normal chat-message path (like plain text) makes InputBar
      // dispatch USER_PROMPT, which starts the "thinking" spinner — and since
      // no assistant turn is ever going to arrive to end it, the spinner spins
      // forever (youcoded — /model, /fast, /effort typed with an argument).
      // So every arg branch below sends straight to the PTY via alsoSendToPty
      // (or the equivalent onModelSwitchCommand flow for /model) instead of
      // falling through to the plain-text send at the bottom of InputBar.
      if (!args) {
        if (input.callbacks.onOpenModelPicker) {
          input.callbacks.onOpenModelPicker();
          return { handled: true };
        }
        return { handled: false };
      }

      if (cmd === '/model') {
        const alias = claudeAliasForModelId(args.trim());
        // Only intercept args we can actually name a model for — an
        // unrecognized argument (a raw dated model id, a typo) falls through
        // to the passthrough branch below exactly as before, since we have
        // nothing honest to show as a confirmation.
        if (alias && input.callbacks.onModelSwitchCommand) {
          const result = input.callbacks.onModelSwitchCommand(alias);
          // WHY no divider drawn here (2026-10-22): Claude Code's "Set model to" reply in the transcript
          // (the `model-switch` event) draws it on every screen and on reopen, and only if it switched.
          if (result === 'sent') return { handled: true };
          if (result === 'blocked') {
            // App.tsx already toasted ("Claude is waiting for your response").
            // Swallow rather than let "/model opus" leak into Claude Code's
            // live Ink menu as if it were a menu keystroke.
            return { handled: true };
          }
          // 'ineligible' (native/shell session) — fall through to passthrough,
          // unchanged from today: a native session has no PTY /model to run,
          // so the text is just sent as an ordinary chat message.
        }
      }

      // Persist fast/effort local state (fire-and-forget) so chips update.
      const modesApi = (window as any).claude?.modes;
      if (cmd === '/fast' && modesApi) {
        // WHY the group (R-1 review 2026-11-18): the old /^on|true|1$/i read as "starts with on, contains true, or
        // ends with 1", so "/fast only" or "/fast version-1" turned Fast mode on. Only an exact on / true / 1 does.
        const on = /^(on|true|1)$/i.test(args.trim());
        // WHY a pop-up on failure (R-1, Destin H-1): the chip follows the saved value, so a failed save used to
        // leave it silently out of step with what Claude Code was just told.
        Promise.resolve(modesApi.set({ fast: on })).catch((cause: unknown) =>
          reportFailure({ what: 'save Fast mode', cause, where: 'slash-command-dispatcher./fast', show: 'toast' }));
      } else if (cmd === '/effort' && modesApi) {
        const lvl = args.trim().toLowerCase();
        if (['low', 'medium', 'high', 'max', 'auto'].includes(lvl)) {
          Promise.resolve(modesApi.set({ effort: lvl })).catch((cause: unknown) =>
            reportFailure({ what: 'save the effort level', cause, where: 'slash-command-dispatcher./effort', show: 'toast' }));
        }
      }
      if (cmd === '/fast' || cmd === '/effort') {
        // Same local-command freeze as /model above — send straight to the
        // PTY instead of through a plain-text chat turn.
        return { handled: true, alsoSendToPty: `${cmd} ${args}\r` };
      }
      // Unrecognized /model argument — let Claude Code's own /model handle it.
      return { handled: false };
    }

    case '/copy': {
      // Claude Code's own /copy goes through shell clipboard commands which
      // are unreliable (especially Android). We do it ourselves via
      // navigator.clipboard for cross-platform consistency.
      if (!input.sessionId || !input.callbacks.getSessionState) return { handled: false };
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/copy'));
      }
      // Parse optional N (default 1 = most recent)
      const n = args ? Math.max(1, parseInt(args.trim(), 10) || 1) : 1;
      const session = input.callbacks.getSessionState(input.sessionId);
      const payload = buildCopyPayload(session, n);

      if (payload.mode === 'empty') {
        input.callbacks.onToast?.(NO_REPLY_TO_COPY);
        return { handled: true };
      }
      if (payload.mode === 'single') {
        // Single block — direct copy, no picker.
        // WHY wait for the write (error inventory 2026-09-10, false message 7): this
        // toasted "Copied to clipboard" before, and regardless of, the write, so a
        // refused clipboard read as a success. It also called
        // navigator.clipboard.writeText directly, which does not exist on a remote
        // browser over plain http — /copy threw there and said nothing at all.
        // copyText tries the clipboard API first (it works with focus in a textarea),
        // falls back to execCommand, and answers whether anything was copied.
        // The dispatcher stays synchronous; the toast arrives when the write settles.
        void copyText(payload.content).then((copied) => {
          // Failure wording is Destin's (batch 1 deck, E-4): the old "select the text and copy it
          // yourself" was unclear, since copying is what the user had just asked for.
          input.callbacks.onToast?.(copied ? 'Copied to clipboard' : "Couldn't copy — please try again.");
        });
        return { handled: true };
      }
      // Multi-block — show picker inline
      input.dispatch({
        type: 'SHOW_COPY_PICKER',
        sessionId: input.sessionId,
        id: `copy-${Date.now()}`,
        options: payload.options,
      });
      return { handled: true };
    }

    case '/resume':
      // Opens ResumeBrowser modal. Does NOT forward to PTY — Claude Code's own
      // /resume is interactive and we replace it with our native browser.
      if (input.callbacks.onResumeCommand) {
        input.callbacks.onResumeCommand();
        return { handled: true };
      }
      return { handled: false };

    case '/config':
    case '/settings': {
      // View-aware: in chat view, open the native Preferences popup. In
      // terminal view, pass through so Claude Code's own /config TUI renders
      // in the terminal (power-user escape hatch).
      if (input.view === 'terminal') return { handled: false };
      if (input.callbacks.onOpenPreferences) {
        input.callbacks.onOpenPreferences();
        return { handled: true };
      }
      return { handled: false };
    }

    case '/cost':
    case '/usage': {
      // Render a snapshot UsageCard inline in chat. Does NOT forward to PTY —
      // we have richer data (rate limits, cache hit rate) than Claude Code's
      // own /cost prints, and we avoid the raw-text PTY output cluttering the
      // terminal view.
      if (!input.sessionId || !input.callbacks.getUsageSnapshot) return { handled: false };
      const snapshot = input.callbacks.getUsageSnapshot(input.sessionId);
      if (!snapshot) {
        // No stats yet — status line hook hasn't fired. Fall through so the
        // user sees Claude Code's native output instead of nothing happening.
        return { handled: false };
      }
      input.dispatch({ type: 'SHOW_USAGE_CARD', sessionId: input.sessionId, snapshot });
      return { handled: true };
    }

    default: {
      // Unrecognized slash command. For Claude Code this is unchanged — handled:
      // false, forwarded to the PTY. For a native session it is the /skill-name
      // path (M3 item 1): the harness owns the catalog, so it decides whether
      // `cmd` names an installed skill, and reports honestly when it does not.
      //
      // Resolving LAST means an installed skill can never shadow a built-in — a
      // marketplace skill called `clear` cannot take over the /clear barrier,
      // because that case returned several branches above.
      //
      // `/` alone carries no command word and is left alone.
      const skill = cmd.slice(1);
      if (!skill) return { handled: false };
      return { handled: false, nativeAction: { kind: 'invoke-skill', skill, ...(args ? { args } : {}) } };
    }
  }
}
