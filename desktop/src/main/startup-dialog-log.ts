// Logs Claude Code's pre-session dialogs (folder trust, bypass warning, anything new) to desktop.log, so a
// session stuck on "Initializing session…" can be diagnosed from a bug report. Local only. Reads the raw PTY
// stream (best-effort text) and stops at the first hook event: hooks run only after every dialog is answered.

/** Claude Code's dialog footer (same phrases as the renderer's parser). */
// Matches the rest of the line so a footer's second half is not read as a new dialog.
const FOOTER = /(Enter to confirm|Esc to (cancel|exit|reject)|Space to select)[^\r\n]*/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g;
const TAIL_MAX = 4000;
export const STARTUP_DIALOG_WARN_MS = 60_000;

type LogFn = (level: 'INFO' | 'WARN', component: string, msg: string, extra?: Record<string, unknown>) => void;

interface Watch {
  tail: string;
  seen: string[];
  firstSeenAt: number | null;
  warnTimer: ReturnType<typeof setTimeout> | null;
}

export class StartupDialogLog {
  private watches = new Map<string, Watch>();

  constructor(private log: LogFn, private now: () => number = Date.now) {}

  begin(sessionId: string): void {
    this.watches.set(sessionId, { tail: '', seen: [], firstSeenAt: null, warnTimer: null });
  }

  output(sessionId: string, data: string): void {
    const w = this.watches.get(sessionId);
    if (!w) return;
    w.tail = (w.tail + data.replace(ANSI, ' ')).slice(-TAIL_MAX);
    const m = FOOTER.exec(w.tail);
    if (!m) return;
    // Nothing above the footer: the stream split an already-logged one.
    if (w.tail.slice(0, m.index).replace(/\s+/g, '').length < 8) {
      w.tail = w.tail.slice(m.index + m[0].length);
      return;
    }
    const excerpt = w.tail.slice(Math.max(0, m.index - 240), m.index + m[0].length)
      .replace(/\s+/g, ' ').trim();
    // Consume the match so redraws are skipped and the next dialog gets its own line.
    w.tail = w.tail.slice(m.index + m[0].length);
    const key = excerpt.slice(-120);
    if (w.seen.includes(key)) return;
    w.seen.push(key);
    w.firstSeenAt ??= this.now();
    this.log('INFO', 'startup-dialog', 'Claude Code is showing a dialog before the session starts', {
      sessionId,
      // A printed "1." means the app can answer by digit; none = arrow navigation.
      numbered: /(^|\s)1\.\s/.test(excerpt),
      excerpt,
    });
    if (!w.warnTimer) {
      w.warnTimer = setTimeout(() => {
        if (!this.watches.has(sessionId)) return;
        this.log('WARN', 'startup-dialog', 'Session still waiting on a Claude Code startup dialog', {
          sessionId,
          waitedMs: this.now() - (w.firstSeenAt ?? this.now()),
          dialogs: w.seen.length,
        });
      }, STARTUP_DIALOG_WARN_MS);
    }
  }

  /** First hook event (Claude Code is running) or the process exited. */
  end(sessionId: string, why: 'started' | 'exited', exitCode?: number): void {
    const w = this.watches.get(sessionId);
    if (!w) return;
    this.watches.delete(sessionId);
    if (w.warnTimer) clearTimeout(w.warnTimer);
    if (w.firstSeenAt !== null) {
      this.log('INFO', 'startup-dialog', why === 'started'
        ? 'Startup dialogs answered; session started'
        : 'Session ended while a startup dialog was showing', {
        // WHY the exit code (two-computer run 10: a moved-in chat's session ended 35 s into the folder question and nothing said why): 0 = the app closed it on purpose, a signal or 1 = the process itself ended
        sessionId, afterMs: this.now() - w.firstSeenAt, dialogs: w.seen.length, ...(exitCode !== undefined ? { exitCode } : {}),
      });
    }
  }
}

interface SessionEvents {
  on(event: 'session-created', cb: (info: { id: string; provider?: string }) => void): unknown;
  on(event: 'pty-output', cb: (sessionId: string, data: string) => void): unknown;
  on(event: 'session-exit', cb: (sessionId: string, exitCode?: number) => void): unknown;
}
interface HookEvents { on(event: 'hook-event', cb: (event: { sessionId?: string }) => void): unknown }

/** Claude Code sessions only, from spawn until first hook event or exit. */
export function attachStartupDialogLog(sessions: SessionEvents, hooks: HookEvents | undefined, log: LogFn, onStarted?: (sessionId: string) => void): StartupDialogLog {
  const trail = new StartupDialogLog(log);
  sessions.on('session-created', (info) => { if ((info.provider ?? 'claude') === 'claude') trail.begin(info.id); });
  sessions.on('pty-output', (sessionId, data) => trail.output(sessionId, data));
  sessions.on('session-exit', (sessionId, exitCode) => trail.end(sessionId, 'exited', exitCode));
  hooks?.on('hook-event', (event) => {
    if (!event.sessionId) return;
    trail.end(event.sessionId, 'started');
    onStarted?.(event.sessionId);
  });
  return trail;
}
