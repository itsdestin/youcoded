// Central router for slash commands typed in chat or picked from the command drawer.
//
// Return shape:
//   { handled: false }                        not ours; caller sends to PTY as normal
//   { handled: true }                         fully intercepted
//   { handled: true, alsoSendToPty: string }  intercepted, but still forward the text
// A leading backslash ("\/clear") bypasses handling.
import { isWatchedChat } from './watch-state';
import type { ChatAction, TimelineEntry, UsageSnapshot, SessionChatState } from './chat-types';
import { buildCopyPayload } from '../utils/extract-copy-blocks';
import { copyText } from '../components/context-menu/clipboard';
import { claudeAliasForModelId, type ClaudeAlias } from '../../shared/model-ids';
import { getCapabilities } from '../platform';
import { reportFailure } from '../utils/report-failure';
import { refusedWhileDisconnected } from './not-connected';
import { attachmentsLeftOut, NO_REPLY_TO_COPY } from '../utils/notice-words';
import { MODES_SAVED_EVENT } from './modes-saved';

/** A host with a record draws the shared lines itself; this screen must not too. */
const hostDraws = (): boolean => getCapabilities().sessionRecord;

export type ViewMode = 'chat' | 'terminal';

export interface DispatcherCallbacks {
  onResumeCommand?: () => void;
  /**
  /** Stats for /cost and /usage; null before the first status data. */
  getUsageSnapshot?: (sessionId: string) => UsageSnapshot | null;
  onOpenPreferences?: () => void;
  onToast?: (message: string) => void;
  /** For /copy. */
  getSessionState?: (sessionId: string) => SessionChatState | undefined;
  onOpenModelPicker?: () => void;
  /** Typed `/model <alias>`: App runs its guarded send and pill update. 'ineligible' =
   *  native/shell (plain-text passthrough); 'blocked' = prompt pending, already toasted. */
  onModelSwitchCommand?: (alias: ClaudeAlias) => 'sent' | 'blocked' | 'ineligible';
}

export interface DispatcherInput {
  raw: string; // before attachment merge
  sessionId: string | null;
  view: ViewMode;
  files: { path: string; name: string; isImage: boolean }[];
  dispatch: React.Dispatch<ChatAction>;
  timeline: TimelineEntry[]; // for commands that need history
  callbacks: DispatcherCallbacks;
  /** Native sessions: UI effects come from the runtime (a `context-clear` event). Clearing
   *  optimistically is irreversible (`seenUuids` dedupes any replay), and the runtime may
   *  refuse while a turn is in flight. */
  deferUiEffectsToRuntime?: boolean;
}

/** A command with a native-runtime implementation; the caller, who knows the provider, picks
 *  the transport. */
export type NativeSlashAction =
  | { kind: 'compact'; focus?: string }
  | { kind: 'clear' }
  /** `skill` is the command word, `args` the rest. */
  | { kind: 'invoke-skill'; skill: string; args?: string };

/** `nativeAction` rides both branches: an unrecognized command is handled:false (Claude Code
 *  gets it on the PTY) while naming an invoke-skill intent for a native session. */
export type DispatcherResult =
  | { handled: false; rewritten?: string; nativeAction?: NativeSlashAction }
  | { handled: true; alsoSendToPty?: string; nativeAction?: NativeSlashAction };

/** Bare commands this screen does itself, so they work disconnected (checked by
 *  tests/compact-clear-offline.test.tsx). */
const SCREEN_ONLY: ReadonlySet<string> = new Set(['/model', '/fast', '/effort', '/copy', '/resume', '/config', '/settings', '/cost', '/usage']);
/** /cost and /usage draw a card only with figures; without, they go to Claude Code. */
export const runsWithoutConnection = (raw: string, hasFigures: () => boolean = () => true): boolean => {
  const command = raw.trim().toLowerCase();
  return SCREEN_ONLY.has(command) && (!USAGE_CARD.has(command) || hasFigures());
};
const USAGE_CARD: ReadonlySet<string> = new Set(['/cost', '/usage']);
/** The commands the switch below carries out itself. */
const BUILT_INS: ReadonlySet<string> = new Set([...SCREEN_ONLY, '/compact', '/clear', '/reset', '/new']);

/** A file ending people paste. A list, not "any dot": a command file may be named like `deploy.prod`. */
const FILE_NAME = /\.(md|markdown|txt|log|csv|json|ya?ml|toml|xml|ini|conf|html?|css|[cm]?[jt]sx?|py|rs|go|java|kt|c|h|cpp|sh|sql|pdf|docx?|xlsx?|pptx?|odt|png|jpe?g|gif|webp|svg|mp[34]|zip)$/i;

/** A path at the top level (`/README.md`), or one whose first folder has a space (`/My Files/notes.md`):
 *  neither shows a second '/' in the first word (card #62). The spaced kind is told from a skill given a
 *  path (`/journal docs/notes.md`) by its capital letter and by ending in a file name. */
function isPathLike(text: string, word: string): boolean {
  if (FILE_NAME.test(word)) return true;
  const line = text.split('\n', 1)[0].trim();
  return /^\/[A-Z][^/]* [^ /]*\//.test(line) && FILE_NAME.test(line);
}

/** Route a slash command. */
export function dispatchSlashCommand(input: DispatcherInput): DispatcherResult {
  const trimmed = input.raw.trim();

  // "\/clear" is sent raw as "/clear".
  if (trimmed.startsWith('\\/')) {
    return { handled: false, rewritten: trimmed.slice(1) };
  }

  if (!trimmed.startsWith('/')) {
    return { handled: false };
  }

  // Command lowercased; args keep their case. Any space ends the word: a new line after it starts the args.
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1);

  // An absolute path is not a command (no command or skill id contains '/'). Only the
  // command word is tested, so path arguments work.
  // Guard: tests/slash-command-dispatcher-filepath.test.ts.
  // A slash with no word ("/ and then…") names no command: it is a message.
  if (cmd === '/' || cmd.includes('/', 1) || isPathLike(trimmed, cmd)) {
    return { handled: false };
  }

  // A built-in command is one only when a space, or nothing, follows it: "/clear" on its own line above more text is a
  // message, and running it would throw the rest away. A skill takes the following lines as its arguments (default).
  const ownLine = spaceIdx !== -1 && trimmed[spaceIdx] !== ' ';
  if (ownLine && BUILT_INS.has(cmd)) return { handled: false };

  switch (cmd) {
    case '/compact': {
      // Show a spinner at once; completion comes from the transcript's compact summary.
      if (!input.sessionId) return { handled: false };
      // One check covers context, command list and skills for every chat type.
      if (refusedWhileDisconnected()) return { handled: true };
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/compact'));
      }
      // For the "freed X tokens" diff; null gives a marker with no number.
      const snapshot = input.callbacks.getUsageSnapshot?.(input.sessionId) ?? null;
      // A host with a record draws the spinner on every screen; only Android's own runtime
      // draws it from here.
      if (!hostDraws()) input.dispatch({
        type: 'COMPACTION_PENDING',
        sessionId: input.sessionId,
        cardId: `compact-${Date.now()}`,
        beforeContextTokens: snapshot?.contextTokens ?? null,
        // Native: runNativeSlashAction ends the spinner.
        ...(input.deferUiEffectsToRuntime ? { awaitsResult: true } : {}),
      });
      // Both the PTY text and the native action; the caller picks by provider.
      return { handled: true, alsoSendToPty: `/compact${args ? ' ' + args : ''}\r`, nativeAction: { kind: 'compact', ...(args.trim() ? { focus: args.trim() } : {}) } };
    }

    case '/clear':
    case '/reset':
    case '/new': {
      // Clears the timeline at once, independent of the PTY write. Attachments stay in the
      // message box, with a warning.
      if (!input.sessionId) return { handled: false };
      if (refusedWhileDisconnected()) return { handled: true }; // as /compact above
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/clear'));
      }
      // Runtime-driven sessions clear when the barrier echoes back; a host with a record
      // draws Claude Code's clear too.
      if (!input.deferUiEffectsToRuntime && !hostDraws()) {
        input.dispatch({
          type: 'CLEAR_TIMELINE',
          sessionId: input.sessionId,
          markerId: `clear-${Date.now()}`,
          timestamp: Date.now(),
        });
      }
      // Native `clear` is a context barrier: the log keeps every line.
      return { handled: true, alsoSendToPty: '/clear\r', nativeAction: { kind: 'clear' } };
    }

    case '/model':
    case '/fast':
    case '/effort': {
      // Bare commands open ModelPickerPopup. Claude Code answers all three locally, so with
      // args they must go to the PTY, never as a chat message: the spinner would never end.
      if (!args) {
        if (input.callbacks.onOpenModelPicker) {
          input.callbacks.onOpenModelPicker();
          return { handled: true };
        }
        return { handled: false };
      }

      if (cmd === '/model') {
        const alias = claudeAliasForModelId(args.trim());
        // Only args we can name a model for; others pass through.
        if (alias && input.callbacks.onModelSwitchCommand) {
          const result = input.callbacks.onModelSwitchCommand(alias);
          // No divider here: the transcript's `model-switch` event draws it if it switched.
          if (result === 'sent') return { handled: true };
          if (result === 'blocked') {
            // Swallow, or the text would hit Claude Code's live menu as keystrokes.
            return { handled: true };
          }
          // 'ineligible': falls through to a plain chat message.
        }
      }

      // Saved so chips update; the event makes them read it now (hooks/useModelModes.ts).
      // WHY nothing is saved here for a chat another device runs: Fast mode and effort are the settings of the device running it, which saves them itself; this device's own file would show a value the chat does not have.
      const modesApi = input.sessionId && isWatchedChat(input.sessionId) ? undefined : window.claude?.modes;
      const save = (mode: { fast: boolean } | { effort: string }, what: string, where: string) => {
        // The chip follows the saved value, so a failed save must be told.
        Promise.resolve(modesApi!.set({ ...mode, ...(input.sessionId ? { sessionId: input.sessionId } : {}) }))
          .then(() => window.dispatchEvent(new Event(MODES_SAVED_EVENT)))
          .catch((cause: unknown) => reportFailure({ what, cause, where, show: 'toast' }));
      };
      const value = args.trim().toLowerCase();
      // Exact match: "/fast only" changes nothing that can be known here, so it saves nothing.
      if (cmd === '/fast' && modesApi && ['on', 'true', '1', 'off', 'false', '0'].includes(value)) {
        save({ fast: ['on', 'true', '1'].includes(value) }, 'save Fast mode', 'slash-command-dispatcher./fast');
      } else if (cmd === '/effort' && modesApi && ['low', 'medium', 'high', 'max', 'auto'].includes(value)) {
        save({ effort: value }, 'save the effort level', 'slash-command-dispatcher./effort');
      }
      if (cmd === '/fast' || cmd === '/effort') {
        // Straight to the PTY, as for /model.
        return { handled: true, alsoSendToPty: `${cmd} ${args}\r` };
      }

      return { handled: false };
    }

    case '/copy': {
      // Done with the app's own clipboard code: Claude Code's /copy is unreliable.
      if (!input.sessionId || !input.callbacks.getSessionState) return { handled: false };
      if (input.files.length > 0 && input.callbacks.onToast) {
        input.callbacks.onToast(attachmentsLeftOut('/copy'));
      }
      // N, default 1 = most recent.
      const n = args ? Math.max(1, parseInt(args.trim(), 10) || 1) : 1;
      const session = input.callbacks.getSessionState(input.sessionId);
      const payload = buildCopyPayload(session, n);

      if (payload.mode === 'empty') {
        input.callbacks.onToast?.(NO_REPLY_TO_COPY);
        return { handled: true };
      }
      if (payload.mode === 'single') {

        // Toast only after the write settles; a refused clipboard must not read as success.
        void copyText(payload.content).then((copied) => {
          input.callbacks.onToast?.(copied ? 'Copied to clipboard' : "Couldn't copy — please try again.");
        });
        return { handled: true };
      }
      input.dispatch({
        type: 'SHOW_COPY_PICKER',
        sessionId: input.sessionId,
        id: `copy-${Date.now()}`,
        options: payload.options,
      });
      return { handled: true };
    }

    case '/resume':
      // Replaced by our browser, not forwarded.
      if (input.callbacks.onResumeCommand) {
        input.callbacks.onResumeCommand();
        return { handled: true };
      }
      return { handled: false };

    case '/config':
    case '/settings': {
      // Terminal view passes through to Claude Code's own /config.
      if (input.view === 'terminal') return { handled: false };
      if (input.callbacks.onOpenPreferences) {
        input.callbacks.onOpenPreferences();
        return { handled: true };
      }
      return { handled: false };
    }

    case '/cost':
    case '/usage': {
      // Our own UsageCard, not forwarded to the PTY.
      if (!input.sessionId || !input.callbacks.getUsageSnapshot) return { handled: false };
      const snapshot = input.callbacks.getUsageSnapshot(input.sessionId);
      if (!snapshot) {
        // No stats yet: let Claude Code answer.
        return { handled: false };
      }
      input.dispatch({ type: 'SHOW_USAGE_CARD', sessionId: input.sessionId, snapshot });
      return { handled: true };
    }

    default: {
      // Unrecognized: handled:false, plus a skill intent for native sessions. Resolved last,
      // so an installed skill can never shadow a built-in.
      const skill = cmd.slice(1);
      if (!skill) return { handled: false };
      // trimStart: a name followed by a blank line would otherwise start the arguments with empty lines.
      return { handled: false, nativeAction: { kind: 'invoke-skill', skill, ...(args ? { args: args.trimStart() } : {}) } };
    }
  }
}
