// persisted-mode.ts — which readings of a Claude Code session's permission mode are KEPT, because what is kept decides how the chat is next reopened or moved.
// WHY (review F3, 2026-12-21): the badge's mode is read off the terminal's text, and a file or web page shown there can contain the very words of the mode footer. The badge is only a picture; a kept value
// becomes a launch flag. So a screen reading is kept only when it could not make a reopen looser than the person made the chat.
import { BADGE_FOR_CC_MODE } from './claude-start-mode';
import { CLAUDE_ORDER, isClaudeMode } from './mesh/carried-mode';

/** How long after a Shift+Tab a looser footer is believed: Claude Code redraws it at once, and a phone over a slow link is read within seconds. */
export const MODE_STEP_MS = 10_000;

export class SessionModeTrust {
  private readonly sessions = new Map<string, { mode: string | null; canBypass: boolean; unsure?: boolean }>();
  /** `mode`: the one the session was launched in. `canBypass`: launched with Skip permissions (or the person's own default), so Claude Code can be switched into it. */
  /** `unsure`: the chat's own mode could not be read, so the launch mode is only a default and is not kept until the session is seen in another. */
  start(sessionId: string, mode: string | null, canBypass: boolean, unsure = false): void { this.sessions.set(sessionId, { mode: mode && isClaudeMode(mode) ? mode : null, canBypass, unsure }); }
  end(sessionId: string): void { this.sessions.delete(sessionId); }
  current(sessionId: string): string | null { return this.sessions.get(sessionId)?.mode ?? null; }
  /** The mode a move to another device may carry. WHY not `current`: while the chat's own mode was never read, the launch mode is only this device's default,
   *  and carrying it would make it the chat's mode everywhere. Nothing is carried then. `fromFile` is what the chat's own record says, for a session not tracked here. */
  moveMode(sessionId: string, fromFile: string | null): string | null {
    const s = this.sessions.get(sessionId);
    return s?.unsure ? null : s?.mode ?? fromFile;
  }

  /** A mode read off the screen. Returns it when it may be kept, else null. */
  fromScreen(sessionId: string, mode: string, steppedAt: number | undefined, now: number): string | null {
    const s = this.sessions.get(sessionId) ?? { mode: null, canBypass: false };
    // WHY never: Claude Code only offers bypass to a session started able to (checked against 2.1.354, docs/cc-dependencies.md).
    if (!isClaudeMode(mode) || (mode === 'bypass' && !s.canBypass)) return null;
    // WHY an unknown starting mode counts as the strictest: nothing can then be shown to be no looser.
    const looser = CLAUDE_ORDER.indexOf(mode) > Math.max(0, s.mode === null ? 0 : CLAUDE_ORDER.indexOf(s.mode));
    if (looser && !(steppedAt !== undefined && now - steppedAt <= MODE_STEP_MS)) return null;
    if (s.unsure && mode === s.mode) return null;
    this.sessions.set(sessionId, { ...s, mode, unsure: false });
    return mode;
  }

  /** The `permission_mode` Claude Code puts on a hook: its own statement, not screen text. Returns the mode when it differs from the one held. */
  fromClaude(sessionId: string, ccMode: unknown): string | null {
    const mode = typeof ccMode === 'string' ? BADGE_FOR_CC_MODE[ccMode] : undefined;
    const s = this.sessions.get(sessionId) ?? { mode: null, canBypass: false };
    if (!mode || mode === s.mode || (mode === 'bypass' && !s.canBypass)) return null;
    this.sessions.set(sessionId, { ...s, mode, unsure: false });
    return mode;
  }
}
