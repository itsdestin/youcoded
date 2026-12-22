import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { agyErrorCopy, agyNoticeText } from '../../utils/agy-error-copy';
import { withReason } from '../../utils/ipc-error';
import { Button, ErrorState, FieldError, SectionLabel, Toggle } from '../ui';
import { SkipPermissionsInfoTooltip } from '../SkipPermissionsInfoTooltip';
import { SkipPermissionsCaption } from '../SkipPermissionsCaption';
import { useFirstTimeGate } from '../FirstTimeWarning';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import { persistLastBinding } from '../RuntimeBinding';
import { runLeaseTakeoverGate } from '../../state/resume-lease-gate';
import { takeoverDialogCopy, type TakeoverDialogPhase } from '../takeover-dialog-copy';
import { AgyNoticeDeclined, createWithAgyNotice } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { isClaudeCode } from '../../../shared/session-capabilities';
import { RESUMING_CLAUDE, RESUMING_NATIVE } from '../../../shared/session-title';

interface PastSession {
  sessionId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  lastModified: number;
  flags?: Partial<Record<string, boolean>>;
  provider?: string;
  missingProject?: boolean;
  notSyncedYet?: boolean;
  /** Pre-fills the picker if this device has that model. */
  lastUsedModel?: import('../../../shared/types').PortableModelRef;
}

interface Props {
  onResumed: (sessionId: string) => void;
  onCancel: () => void;
}

const MAX_ROWS = 20;

/**
 * Resume in the buddy window: the recent few only. A native resume always offers the model
 * picker, never auto-launches a stored binding; the takeover gate never hard-blocks
 * (resume-lease-gate.ts). Pinned by tests/BuddyResumeList.test.tsx.
 */
export function BuddyResumeList({ onResumed, onCancel }: Props) {
  const [rows, setRows] = useState<PastSession[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [choice, setChoice] = useState<ModelChoice | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** No modal layer here. */
  const [takeover, setTakeover] = useState<{ device: string; phase: TakeoverDialogPhase } | null>(null);
  const takeoverResolveRef = useRef<((choice: boolean) => void) | null>(null);
  useEffect(() => () => { takeoverResolveRef.current?.(false); }, []);

  const [loadAttempt, setLoadAttempt] = useState(0);

  const [defaultAlias, setDefaultAlias] = useState('sonnet');
  const [defaultDangerous, setDefaultDangerous] = useState(false);
  // The open row's own Skip permissions switch; null = the default. Shown before it can apply, as on every Resume with the switch.
  const [skipChoice, setSkipChoice] = useState<boolean | null>(null);
  const skip = skipChoice ?? defaultDangerous;
  const { gate, dialog: skipWarning } = useFirstTimeGate('skip-permissions');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const past = await window.claude.session.browse();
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
      } catch { /* the alias falls back to sonnet */ }
    })();
    return () => { cancelled = true; };
  }, [loadAttempt]);

  const visible = useMemo(() => (rows ?? [])
    .filter((s) => !s.flags?.complete)
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, MAX_ROWS), [rows]);

  const askTakeover = useCallback((device: string, phase: TakeoverDialogPhase) =>
    new Promise<boolean>((resolve) => {
      // So nothing awaits forever.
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

  const rowChoice = useCallback((s: PastSession): ModelChoice | null => {
    if (s.provider === 'native') return choice?.runtime === 'native' ? choice : null;
    if (s.provider === 'antigravity') return { runtime: 'antigravity' };
    return choice?.runtime === 'claude' ? choice : { runtime: 'claude', alias: defaultAlias };
  }, [choice, defaultAlias]);

  const resume = useCallback(async (s: PastSession) => {
    const picked = rowChoice(s);
    if (!picked) return; // native row with no model: the button is disabled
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
          await window.claude.buddy.openMain({ resume: s.sessionId });
          onCancel();
        },
        onWarn: setWarning,
        open: () => createWithAgyNotice(buildSessionCreateArgs({
        // RESUMING_*: main's title feeder must see placeholders (shared/session-title.ts).
        name: picked.runtime === 'claude' ? RESUMING_CLAUDE : RESUMING_NATIVE,
        cwd: s.projectPath,
        runtime: picked.runtime,
        model: picked.runtime === 'claude' ? picked.alias : undefined,
        skipPermissions: isClaudeCode(s.provider) && skip,
        binding: native ? { providerId: picked.providerId, modelId: picked.modelId } : null,
        resumeSessionId: s.sessionId,
        })),
      });
      if (!info) { setResuming(null); return; }
      onResumed(info.id);
    } catch (e) {
      if (!(e instanceof AgyNoticeDeclined)) {
        const agy = agyErrorCopy(e instanceof Error ? e.message : String(e));
        setError(agy ? agyNoticeText(agy) : withReason('resume this conversation', e));
      }
      setResuming(null);
    }
  }, [rowChoice, askTakeover, skip, onResumed]);

  if (takeover) {
    const copy = takeoverDialogCopy(takeover.phase, takeover.device);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '0 4px' }}>
        <p className="text-xs text-fg" style={{ margin: 0, lineHeight: 1.45 }}>{copy.lead}</p>
        {copy.consequence && (
          <p className="text-3xs text-fg-muted" style={{ margin: 0, lineHeight: 1.45 }}>{copy.consequence}</p>
        )}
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
        <SectionLabel>Recent</SectionLabel>
        <Button variant="secondary" size="sm" onClick={onCancel}>
          Back
        </Button>
      </div>

      {rows === null ? (
        <p className="text-3xs text-fg-muted" style={{ margin: 0 }}>Loading…</p>
      ) : loadFailed ? (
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
                    setChoice(null);
                    setSkipChoice(null);
                    setExpandedId(expanded ? null : s.sessionId);
                  }}
                  style={{
                    display: 'flex', width: '100%', alignItems: 'baseline', gap: 6,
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
                  {s.missingProject
                    ? `Its project folder isn't on this device`
                    : s.notSyncedYet
                      ? `Hasn't synced to this device yet`
                      : basename(s.projectPath)}
                </div>
                {expanded && !blocked && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '4px 8px 8px' }}>
                    {s.provider !== 'antigravity' && <ModelPicker
                      value={picked}
                      onSelect={setChoice}
                      prefill={s.lastUsedModel}
                      includeClaude={isClaudeCode(s.provider)}
                      includeNative={s.provider === 'native'}
                      emptyLabel="Choose a model…"
                    />}
                    {isClaudeCode(s.provider) && (
                      <>
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-medium text-fg-muted inline-flex items-center">
                            Skip permissions
                            <SkipPermissionsInfoTooltip />
                          </label>
                          <Toggle checked={skip} onChange={(on) => (on ? gate(() => setSkipChoice(true)) : setSkipChoice(false))} tone="danger" aria-label="Skip permissions" />
                        </div>
                        {skip && <SkipPermissionsCaption />}
                      </>
                    )}
                    <Button
                      size="sm"
                      variant={isClaudeCode(s.provider) && skip ? 'danger' : 'primary'}
                      disabled={!picked || resuming === s.sessionId}
                      onClick={() => resume(s)}
                    >
                      {resuming === s.sessionId ? 'Resuming…' : isClaudeCode(s.provider) && skip ? 'Resume (dangerous)' : 'Resume'}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {skipWarning}
      {warning && <FieldError as="p">{warning}</FieldError>}
      {error && <FieldError as="p">{error}</FieldError>}
    </div>
  );
}

function basename(path: string): string {
  const parts = (path || '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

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
