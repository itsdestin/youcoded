// BackupStatusAndRestore.tsx — the two Mesh pieces of Settings → Backup & sync (walkthrough-1, Destin's picks):
//   * Q-2 "the pill": the GitHub backup's row with a tinted pill at the right — the time of the last upload, amber after 48 hours, "Failed" in red with the app's red notice under it.
//   * Q-1 "backup": ONE "Restore from backup" row, whichever backup is configured (GitHub today; Drive and iCloud appear here the moment the engine wires their restore).
// WHY its own file: SyncPanel.tsx is at its line budget, and none of this belongs to the old two-way sync it draws.
// Reused, nothing new: Pill (the friends panel's Online pill), ErrorState (the red notice with Try again), CARD_LEVEL_1 rows, SectionLabel, ConnectGithubModal (the app's existing GitHub sign-in again).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Callout, CARD_LEVEL_1, Dialog, ErrorState, Pill, SectionLabel } from '../ui';
import type { PillTone } from '../ui/Pill';
import ConnectGithubModal from '../ConnectGithubModal';
import { relativeMs } from '../device-activity-label';
import { getCapabilities } from '../../platform';
import { useScreenOpen } from '../../shoot-mode';
import type { MeshBackupProvider, MeshState, MeshRestoreFromBackupResult } from '../../../shared/mesh-devices-types';
import { backupWords as B } from './mesh-words';

/** The backup turns amber after this long without an upload (the engine's own number, switchover/lane.ts AMBER_AFTER_MS). */
export const AMBER_AFTER_MS = 48 * 3_600_000;
type Provider = MeshBackupProvider;
type Backup = NonNullable<MeshState['backup']>;

/** What the status shows. Pure, so the screens and the tests use the same ladder. */
export function backupLook(b: Backup, now: number): { label: string; tone: PillTone; pill: string; failed: boolean } {
  if (b.failures.length > 0) return { label: B.failedLabel, tone: 'danger', pill: B.failedPill, failed: true };
  if (b.lastOkMs === null) return { label: B.never, tone: 'neutral', pill: B.neverPill, failed: false };
  const late = now - b.lastOkMs > AMBER_AFTER_MS;
  return { label: late ? B.stale : B.recent, tone: late ? 'warning' : 'ok', pill: relativeMs(b.lastOkMs, now), failed: false };
}

/** What the last "Try again" answered (the engine's `mesh:backup-now`), by its own reason. */
type TryOutcome = { reason: 'off' | 'sign-in' | 'private-check' | 'network' | 'failed' } | null;

/** The status row and, below it, its red notice when the upload failed. `running` = a "Try again" is in progress. `outcome` = how the last one ended (null = none yet).
 *  WHY the buttons follow the engine's reason: sign-in is the one cause the person can fix (the app's Reconnect GitHub); `off` has nothing to press; every other reason is the general failure with Try again, never a cause we do not know. */
export function BackupStatusRow({ backup, now, running = false, outcome = null, onTryAgain, onSignIn }: { backup: Backup; now: number; running?: boolean; outcome?: TryOutcome; onTryAgain?: () => void; onSignIn?: () => void }) {
  const look = backupLook(backup, now);
  const authCode = backup.failures.some((f) => f.code === 'github-auth');
  const needsSignIn = outcome ? outcome.reason === 'sign-in' : authCode;
  const off = outcome?.reason === 'off';
  const message = running ? B.backingUp : needsSignIn ? 'GitHub sign-in needed. Reconnect GitHub to resume backups.' : B.failedBody;
  const signInAction = needsSignIn && onSignIn ? [{ label: 'Reconnect GitHub', onClick: onSignIn }] : undefined;
  return (
    <div data-backup-status={look.failed ? 'failed' : look.tone}>
      <SectionLabel className="mb-2">{look.label}</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2.5`}>
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm font-semibold text-fg min-w-0">{B.title}</div>
          <Pill tone={look.tone} dot={!look.failed}>{look.pill}</Pill>
        </div>
        {look.failed && (off || !onTryAgain
          // `off`: backing up is not switched on here, so there is nothing to press; no engine call: no Try again (a button must do what it says), but Reconnect GitHub still works
          ? <Callout tone="danger" actions={!off && signInAction ? <Button variant="secondary" size="sm" onClick={onSignIn}>Reconnect GitHub</Button> : undefined}>{message}</Callout>
          : <ErrorState message={message} onRetry={onTryAgain} busy={running} {...(signInAction ? { moreActions: signInAction } : {})} />)}
      </div>
    </div>
  );
}

/** The one Restore row. Pressing it restores from the one wired backup, or asks which when several are. */
function RestoreRow({ providers, busy, result, onRestore }: {
  providers: Provider[]; busy: boolean; result: MeshRestoreFromBackupResult | null; onRestore: (p: Provider) => void;
}) {
  const [pick, setPick] = useState(false);
  // photo-only: the choice, opened by its name
  useScreenOpen('settings/sync/restore-pick', () => setPick(true));
  const press = (): void => { if (providers.length === 1) onRestore(providers[0]); else setPick(true); };
  return (
    <div data-restore-row="">
      <SectionLabel className="mb-2">{B.restoreLabel}</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2.5`}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-fg">{B.restoreTitle}</div>
            <div className="text-2xs mt-0.5 leading-relaxed text-fg-muted">{B.restoreBody}</div>
          </div>
          <Button variant="secondary" size="sm" className="shrink-0" disabled={busy} onClick={press}>{busy ? B.restoring : B.restoreButton}</Button>
        </div>
        {result && <RestoreResult result={result} onTryAgain={press} />}
      </div>
      <Dialog open={pick} onClose={() => setPick(false)} size="panel" title={B.pickTitle} screen="settings/sync/restore-pick">
        <div className="flex flex-col gap-2">
          {providers.map((p) => <Button key={p} variant="secondary" onClick={() => { setPick(false); onRestore(p); }}>{B.providerName[p]}</Button>)}
        </div>
      </Dialog>
    </div>
  );
}

function RestoreResult({ result, onTryAgain }: { result: MeshRestoreFromBackupResult; onTryAgain: () => void }) {
  if (result.ok) {
    const n = result.notOnDevice + result.keptAsVersion;
    return <p className="text-2xs leading-relaxed text-fg-muted" data-restore-result="ok">{!result.complete ? B.restoredPartial : n === 0 ? B.restoredNone : B.restored(n)}</p>;
  }
  const r = result.failure.reason;
  // a plain, accurate sentence for what the engine named; `failed` is the general one (never a guessed cause)
  if (r === 'not-paired') return <p className="text-2xs text-fg-muted" data-restore-result="not-paired">{B.notPaired}</p>;
  if (r === 'off') return <p className="text-2xs text-fg-muted" data-restore-result="off">{B.notSwitchedOn}</p>;
  if (r === 'no-github') return <p className="text-2xs text-fg-muted" data-restore-result="no-github">{B.noGithub}</p>;
  // `failed`, and `not-available` (the engine has no restore for that provider): the general sentence, never an invented cause
  return <ErrorState message={B.failed} onRetry={onTryAgain} />;
}

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);
/** The backups whose restore the engine can really do today. WHY an explicit list (not the presence of `restoreFromBackup`): the channel exists for Drive and iCloud too but answers `not-available` for them, which would be a dead button.
 *  Add a provider here when its restore is built. */
const RESTORABLE_PROVIDERS: readonly Provider[] = ['github'];
/** Which configured backups can be restored FROM, right now: only those wired in RESTORABLE_PROVIDERS whose call exists (never a dead button). */
export function wiredProviders(configured: Provider[], mesh: ReturnType<typeof bridge>): Provider[] {
  return configured.filter((p) => RESTORABLE_PROVIDERS.includes(p) && !!(mesh?.restoreFromBackup || (p === 'github' && mesh?.restoreFromGithub)));
}
async function runRestore(p: Provider, mesh: NonNullable<ReturnType<typeof bridge>>): Promise<MeshRestoreFromBackupResult> {
  // GitHub keeps its own channel until the engine's neutral one is there; Drive and iCloud only ever use the neutral one
  try {
    if (p === 'github' && mesh.restoreFromGithub) return await mesh.restoreFromGithub();
    if (mesh.restoreFromBackup) return await mesh.restoreFromBackup({ provider: p });
  } catch { /* benign: a thrown call is the general "could not restore" below, no cause is known */ }
  return { ok: false, failure: { reason: 'failed' } };
}

/** The pieces, placed at the top of Backup & sync. `configured` = the backups this device has set up. Draws nothing where this device has no cloud backup of its own (an iPhone, a screen that only watches a computer). */
export function BackupStatusAndRestore({ configured }: { configured: Provider[] }) {
  const [state, setState] = useState<MeshState | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MeshRestoreFromBackupResult | null>(null);
  const [signIn, setSignIn] = useState(false);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<TryOutcome>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const retry = useRef(true); // one more try if the first read fails; after that the push
  const read = useCallback((): Promise<void> => {
    const m = bridge();
    if (!m) return Promise.resolve();
    // WHY a failed read keeps what is shown: the status is a fact the engine last told us; a missed poll proves nothing
    return m.state().then((s) => { if (alive.current) { setState(s); setNow(Date.now()); } }, (cause) => { console.warn('[backup-status] could not read the backup state', cause); if (retry.current) { retry.current = false; setTimeout(() => { if (alive.current) void read(); }, 5_000); } });
  }, []);
  useEffect(() => {
    void read();
    const off = bridge()?.onStateChanged?.((s) => { if (alive.current) { setState(s); setNow(Date.now()); } });
    // Only the clock behind "how long ago": nothing is asked, and nothing ticks while the window is hidden.
    const t = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 20_000);
    const onShow = (): void => { if (!document.hidden) setNow(Date.now()); };
    document.addEventListener('visibilitychange', onShow);
    return () => { off?.(); clearInterval(t); document.removeEventListener('visibilitychange', onShow); };
  }, [read]);
  const restore = useCallback((p: Provider) => {
    const m = bridge(); if (!m) return;
    setBusy(true); setResult(null);
    void runRestore(p, m).then((r) => { if (!alive.current) return; setBusy(false); setResult(r); if (r.ok) void read(); });
  }, [read]);
  // "Try again" runs the engine's own back-up-now; the status then comes from the state it writes (the pill), never from this answer alone
  const tryAgain = useCallback(() => {
    const m = bridge(); if (!m?.backupNow) return;
    setRunning(true);
    void m.backupNow().then((r) => { if (alive.current) setOutcome(r.ok ? null : { reason: r.failure.reason }); }, () => { if (alive.current) setOutcome({ reason: 'failed' }); })
      .then(() => read()).finally(() => { if (alive.current) setRunning(false); });
  }, [read]);
  // WHY: an answer about an old failure must not colour a later, different one
  const healthy = !!state?.backup && state.backup.failures.length === 0;
  useEffect(() => { if (healthy) setOutcome(null); }, [healthy]);
  if (!getCapabilities().ownBackup) return null;
  // WHY only with the Mesh running: both restore calls answer "off" otherwise, so the button could only fail
  const meshRunning = !!state?.on && !state.startFailed && !state.switchBlocked;
  const providers = meshRunning ? wiredProviders(configured, bridge()) : [];
  const backup = state?.on ? state.backup : undefined;
  if (!backup && providers.length === 0) return null;
  const authFailed = !!backup?.failures.some((f) => f.code === 'github-auth');
  return (
    <div className="space-y-4">
      {backup && <BackupStatusRow backup={backup} now={now} running={running} outcome={outcome} onTryAgain={bridge()?.backupNow ? tryAgain : undefined} onSignIn={authFailed || outcome?.reason === 'sign-in' ? () => setSignIn(true) : undefined} />}
      {providers.length > 0 && <RestoreRow providers={providers} busy={busy} result={result} onRestore={restore} />}
      {signIn && <ConnectGithubModal onClose={() => setSignIn(false)} onConnected={() => { setSignIn(false); setOutcome(null); void read(); }} />}
    </div>
  );
}

/** Which backups this device has set up (GitHub: the main backup is on, or a GitHub destination exists; Drive and iCloud: a destination of that kind). Kept here so SyncPanel stays at its line budget. */
export function backupProviders(backends: ReadonlyArray<{ type: Provider }> | undefined, mainOn: boolean): Provider[] {
  const out: Provider[] = [];
  if (mainOn || backends?.some((b) => b.type === 'github')) out.push('github');
  for (const t of ['drive', 'icloud'] as const) if (backends?.some((b) => b.type === t)) out.push(t);
  return out;
}
