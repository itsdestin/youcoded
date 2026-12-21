import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, ErrorState, FieldError, SectionLabel } from '../ui';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import { persistLastBinding } from '../RuntimeBinding';
import { runLeaseTakeoverGate } from '../../state/resume-lease-gate';
import { takeoverDialogCopy, type TakeoverDialogPhase } from '../takeover-dialog-copy';
import { AgyNoticeDeclined, createWithAgyNotice } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { isClaudeCode } from '../../../shared/session-capabilities';
import { RESUMING_CLAUDE, RESUMING_NATIVE } from '../../../shared/session-title';

/** The subset of session.browse()'s row this list reads. The full shape lives
 *  on ResumeBrowser; restating only what is used keeps the two from coupling. */
interface PastSession {
  sessionId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  lastModified: number;
  flags?: Partial<Record<string, boolean>>;
  provider?: string;
  /** The conversation's project folder is not on this device — nothing to resume into. */
  missingProject?: boolean;
  /** The folder is here but the transcript hasn't been pulled down yet. */
  notSyncedYet?: boolean;
  /** The model this conversation last ran a turn with — pre-fills the picker
   *  when that model exists on THIS device. No match leaves it un-prefilled. */
  lastUsedModel?: import('../../../shared/types').PortableModelRef;
}

interface Props {
  /** Called with the newly-created session id once a resume launches. */
  onResumed: (sessionId: string) => void;
  /** Back to the welcome buttons. */
  onCancel: () => void;
}

/** How many conversations the floater lists. The full browser (search, project
 *  filters, tags, notes) stays in the main window — this is the recent shelf. */
const MAX_ROWS = 20;

/**
 * Resume a past conversation from inside the buddy floater.
 *
 * WHY THIS EXISTS (Destin, 2026-09-10). The floater's "Resume session" button
 * was a placeholder written in July: clicking it printed "Open Resume from the
 * main window for now" and did nothing else. Asked what it should do, Destin
 * chose a short list inside the buddy over bouncing to the main window — the
 * point of the floater is finishing a job without leaving it.
 *
 * Deliberately NOT the Resume Browser. That modal is search + project filters +
 * tag picker + notes + rename, and none of it fits 320px. This is the last
 * {@link MAX_ROWS} conversations, newest first, tap to pick one back up. Anything
 * more is what the main window is for.
 *
 * Two rules it must honour, both of which are the reason it reuses shared code
 * rather than reimplementing the flow:
 *   · Native resume ALWAYS offers the model selector and NEVER auto-launches a
 *     stored binding (Destin's ruling, Task 6). So does this list.
 *   · The conversation-lease takeover gate never hard-blocks and tells the
 *     truth about which of the three states it is in — see resume-lease-gate.ts.
 *
 * Pinned by tests/BuddyResumeList.test.tsx.
 */
export function BuddyResumeList({ onResumed, onCancel }: Props) {
  const [rows, setRows] = useState<PastSession[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [choice, setChoice] = useState<ModelChoice | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The lease gate's question, rendered inline — the buddy has no modal layer. */
  const [takeover, setTakeover] = useState<{ device: string; phase: TakeoverDialogPhase } | null>(null);
  const takeoverResolveRef = useRef<((choice: boolean) => void) | null>(null);
  // Closing the list is a decline, not a suspended handoff that can resume later.
  useEffect(() => () => { takeoverResolveRef.current?.(false); }, []);

  // WHY a load attempt counter: the failed-load notice offers Try again (below), which
  // re-runs the load effect; bumping this is the whole retry.
  const [loadAttempt, setLoadAttempt] = useState(0);

  const [defaultAlias, setDefaultAlias] = useState('sonnet');
  const [defaultDangerous, setDefaultDangerous] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const past = await (window as any).claude.session.browse();
        if (cancelled) return;
        setRows(Array.isArray(past) ? past : []);
      } catch {
        if (!cancelled) { setRows([]); setLoadFailed(true); }
      }
    })();
    (async () => {
      try {
        const d = await window.claude.defaults?.get?.();
        if (cancelled || !d) return;
        setDefaultAlias(d.model ?? 'sonnet');
        setDefaultDangerous(d.skipPermissions ?? false);
      } catch { /* best-effort — the alias below falls back to sonnet */ }
    })();
    return () => { cancelled = true; };
  }, [loadAttempt]);

  // Newest first, completed ones hidden. `complete` is the flag the main browser
  // hides behind its "Show complete" switch; with no room for that switch here,
  // honour the flag's intent rather than showing conversations the user filed away.
  const visible = useMemo(() => (rows ?? [])
    .filter((s) => !s.flags?.complete)
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, MAX_ROWS), [rows]);

  const askTakeover = useCallback((device: string, phase: TakeoverDialogPhase) =>
    new Promise<boolean>((resolve) => {
      // One resolver slot, same reentrancy guard App uses: a second ask while one
      // is pending resolves the first as declined so nothing awaits forever.
      takeoverResolveRef.current?.(false);
      takeoverResolveRef.current = resolve;
      setTakeover({ device, phase });
    }), []);

  const answerTakeover = useCallback((answer: boolean) => {
    setTakeover(null);
    const r = takeoverResolveRef.current;
    takeoverResolveRef.current = null;
    r?.(answer);
  }, []);

  /** What a row will launch on, once expanded. Native rows start with nothing
   *  chosen — that is the "never auto-launch a binding" rule, not an oversight. */
  const rowChoice = useCallback((s: PastSession): ModelChoice | null => {
    if (s.provider === 'native') return choice?.runtime === 'native' ? choice : null;
    // WHY its own arm: an Antigravity row resumes on Antigravity's own agent and offers no model pick (the picker below is hidden for it).
    if (s.provider === 'antigravity') return { runtime: 'antigravity' };
    return choice?.runtime === 'claude' ? choice : { runtime: 'claude', alias: defaultAlias };
  }, [choice, defaultAlias]);

  const resume = useCallback(async (s: PastSession) => {
    const picked = rowChoice(s);
    if (!picked) return; // native row with no model chosen — the button is disabled
    setResuming(s.sessionId);
    setError(null);
    setWarning(null);
    try {
      const native = picked.runtime === 'native';
      if (native) persistLastBinding({ providerId: picked.providerId, modelId: picked.modelId });
      const info = await runLeaseTakeoverGate({
        claudeSessionId: s.sessionId,
        askTakeover,
        onHandoff: async () => {
          // WHY: buddy has no full-size read/draft tab; hand the selected
          // conversation to the main window's approved pending flow instead.
          await window.claude.buddy.openMain({ resume: s.sessionId });
          onCancel();
        },
        onWarn: setWarning,
        // The backend owns the claim through startup; this surface only retries.
        open: () => createWithAgyNotice(buildSessionCreateArgs({
        // The RESUMING_* constants, not a bare literal: main's title feeder has
        // to RECOGNISE these as placeholders or auto-titling stays blocked for
        // the whole resumed conversation (shared/session-title.ts).
        name: picked.runtime === 'claude' ? RESUMING_CLAUDE : RESUMING_NATIVE,
        cwd: s.projectPath,
        runtime: picked.runtime,
        model: picked.runtime === 'claude' ? picked.alias : undefined,
        skipPermissions: defaultDangerous,
        binding: native ? { providerId: picked.providerId, modelId: picked.modelId } : null,
        resumeSessionId: s.sessionId,
        })),
      });
      if (!info) { setResuming(null); return; }
      onResumed(info.id);
    } catch (e) {
      // Cancel on the Antigravity notice is the person's own answer, not a failure.
      if (!(e instanceof AgyNoticeDeclined)) setError("Couldn't resume this conversation.");
      setResuming(null);
    }
  }, [rowChoice, askTakeover, defaultDangerous, onResumed]);

  // ── The inline takeover ask. Replaces main's modal; same words. ────────────
  if (takeover) {
    const copy = takeoverDialogCopy(takeover.phase, takeover.device);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '0 4px' }}>
        <p className="text-xs text-fg" style={{ margin: 0, lineHeight: 1.45 }}>{copy.lead}</p>
        {copy.consequence && (
          <p className="text-3xs text-fg-muted" style={{ margin: 0, lineHeight: 1.45 }}>{copy.consequence}</p>
        )}
        {/* WHY stacked, filled on top (decisions "Button arrangement by width" + "Stacked
            order"; the buddy follows the popup rules): a 320px window is a narrow popup.
            Same shape as BuddyWelcome's stacked pair and the new-session form above. */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Button variant="primary" size="sm" className="w-full" onClick={() => answerTakeover(true)}>{takeover.phase === 'claim-denied' ? 'Try again' : 'Take over'}</Button>
          <Button variant="secondary" size="sm" className="w-full" onClick={() => answerTakeover(false)}>{takeover.phase === 'claim-denied' ? 'Leave it' : 'Never mind'}</Button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        {/* SectionLabel: the design guide's section heading. */}
        <SectionLabel>Recent</SectionLabel>
        {/* WHY outlined (guide: secondary actions are outlined, never bare
            text): was a hand-rolled borderless text button. */}
        <Button variant="secondary" size="sm" onClick={onCancel}>
          Back
        </Button>
      </div>

      {rows === null ? (
        <p className="text-3xs text-fg-muted" style={{ margin: 0 }}>Loading…</p>
      ) : loadFailed ? (
        // WHY ErrorState with Try again (guide: an error with nothing to press is the notice box
        // with Try again): was a grey line, a dead end. Copies FolderSwitcher's "Couldn't load
        // your projects." — the same inline box, in the same buddy window's new-session form.
        <ErrorState
          variant="inline"
          message="Couldn't load your conversations."
          onRetry={() => { setRows(null); setLoadFailed(false); setLoadAttempt((n) => n + 1); }}
        />
      ) : visible.length === 0 ? (
        <p className="text-3xs text-fg-muted" style={{ margin: 0 }}>No conversations to pick up yet.</p>
      ) : (
        <div className="scroll-mask" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, minHeight: 0 }}>
          {visible.map((s) => {
            const blocked = s.missingProject || s.notSyncedYet;
            const expanded = expandedId === s.sessionId;
            const picked = rowChoice(s);
            return (
              <div key={s.sessionId}>
                <button
                  disabled={!!blocked}
                  onClick={() => {
                    // Opening a different row drops the previous row's pick: a
                    // model chosen for one conversation must never silently
                    // become the model another one resumes on.
                    setChoice(null);
                    setExpandedId(expanded ? null : s.sessionId);
                  }}
                  style={{
                    display: 'flex', width: '100%', alignItems: 'baseline', gap: 6,
                    // WHY the theme token, not a hand-set 8px (guide principle 2).
                    padding: '6px 8px', border: 'none', borderRadius: 'var(--radius-md)',
                    background: expanded ? 'var(--inset)' : 'transparent',
                    cursor: blocked ? 'default' : 'pointer',
                    opacity: blocked ? 0.55 : 1,
                    color: 'var(--fg)', textAlign: 'left',
                  }}
                >
                  <span className="text-xs" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.name || basename(s.projectPath)}
                  </span>
                  <span className="text-3xs text-fg-muted" style={{ flexShrink: 0 }}>{relativeTime(s.lastModified)}</span>
                </button>
                <div className="text-3xs text-fg-muted" style={{ padding: '0 8px 2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {/* Say WHY a row can't be picked up rather than leaving a dead
                      grey line — the two states are genuinely different. */}
                  {s.missingProject
                    ? `Its project folder isn't on this device`
                    : s.notSyncedYet
                      ? `Hasn't synced to this device yet`
                      : basename(s.projectPath)}
                </div>
                {expanded && !blocked && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '4px 8px 8px' }}>
                    {/* WHY hidden for an Antigravity row: its model is Antigravity's own, so there is nothing to pick. */}
                    {s.provider !== 'antigravity' && <ModelPicker
                      value={picked}
                      onSelect={setChoice}
                      // Opens on the model this conversation last ran with, when
                      // that model exists here. Never a fallback guess — see the
                      // prop's own note.
                      prefill={s.lastUsedModel}
                      // A resume cannot move a conversation between runtimes —
                      // the transcript belongs to the engine that wrote it.
                      includeClaude={isClaudeCode(s.provider)}
                      includeNative={s.provider === 'native'}
                      emptyLabel="Choose a model…"
                    />}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!picked || resuming === s.sessionId}
                      onClick={() => resume(s)}
                    >
                      {resuming === s.sessionId ? 'Resuming…' : 'Resume'}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* The notice box in miniature, not amber words (small-fixes-3#SF3-10; guide "a short error
          line is the notice box in miniature"). */}
      {warning && <FieldError as="p">{warning}</FieldError>}
      {/* WHY FieldError, not a grey line (decisions "Fix batch: error lines"): a short error line
          is the small tinted box. The row's Resume button above is the way to try again. */}
      {error && <FieldError as="p">{error}</FieldError>}
    </div>
  );
}

/** Last path segment, for naming a conversation by its folder. */
function basename(path: string): string {
  const parts = (path || '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Compact age — the row has room for about six characters.
 *  WHY a short date past 7 days, not `${weeks}w` (bug fix: a session from
 *  months ago read as "60w", which nobody can place on a calendar): a date
 *  reads at a glance, same compact shape ModelProvidersPopup already uses for
 *  "installed on" dates. */
function relativeTime(ts: number): string {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
