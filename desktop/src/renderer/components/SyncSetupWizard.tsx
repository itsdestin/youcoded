/** Guided backup setup for Google Drive, GitHub or iCloud, a sub-view of the Backup & sync popup. No jargon. */

import { createContext, useContext, useRef, useState, useEffect, useCallback } from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, CloseButton, ErrorState, FieldError, FieldRow, LoadingState, Pill, SectionLabel, SettingRow, TextInput, Toggle, Radio, RadioGroup, Callout } from './ui';
import { isAndroid as checkIsAndroid, isRemoteMode } from '../platform';
import { backupTypeOffered, detectDesktopOS, type DesktopOS } from './backup-availability';

import { useEscClose } from '../hooks/use-esc-close';
import { BackupLogo } from './BackupLogo';
import { useScrollFade } from '../hooks/useScrollFade';
import { plainMessage } from '../utils/ipc-error';

type BackendType = 'drive' | 'github' | 'icloud';
type WizardStep = 'type' | 'prereqs' | 'auth' | 'configure';

interface PrereqStatus {
  rcloneInstalled: boolean;
  gdriveConfigured: boolean;
  gdriveRemoteName: string | null;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  ghUsername: string | null;
  icloudPath: string | null;
}

const BACKEND_LABELS: Record<BackendType, string> = {
  drive: 'Google Drive',
  github: 'GitHub',
  icloud: 'iCloud',
};

/** What a step puts in the popup's header. Steps draw no header of their own. */
export type WizardHeaderInfo = { title: string; onBack?: () => void };
export const WizardHeaderContext = createContext<((h: WizardHeaderInfo | null) => void) | null>(null);

function WizardHeader({ title, onBack, onClose }: { title: string; onBack?: () => void; onClose: () => void }) {
  const report = useContext(WizardHeaderContext);
  // Stable back callback: the step's changes every render and reporting it would loop.
  const backRef = useRef(onBack);
  backRef.current = onBack;
  const hasBack = !!onBack;
  useEffect(() => {
    if (!report) return;
    report({ title, onBack: hasBack ? () => backRef.current?.() : undefined });
  }, [report, title, hasBack]);
  useEffect(() => () => { report?.(null); }, [report]);
  if (report) return null;
  return (
    <div className="flex items-center justify-between px-4 py-3 border-b border-edge shrink-0">
      <div className="flex items-center gap-2">
        {onBack && (
          <button onClick={onBack} className="text-fg-muted hover:text-fg-2 w-6 h-6 flex items-center justify-center rounded hover:bg-inset">
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>
        )}
        <h2 className="text-sm font-bold text-fg">{title}</h2>
      </div>
      <CloseButton onClick={onClose} label="Close setup wizard" />
    </div>
  );
}

interface SyncSetupWizardProps {
  /** Skips the type picker. */
  initialType?: BackendType;
  existingBackends: Array<{ type: BackendType; config: Record<string, string> }>;
  /**
   * REJECT if the destination could not be saved (keeps the wizard open on its error). Resolve once SAVED: the
   * first upload runs in the background.
   */
  onComplete: (instance: {
    type: BackendType;
    label: string;
    syncEnabled: boolean;
    config: Record<string, string>;
  }) => Promise<void>;
  onClose: () => void;
  /** Jump straight to reconnecting this backend (a push-failure warning's "Fix it"). */
  preselectedBackendId?: string;
  /** Required with preselectedBackendId. */
  preselectedBackendType?: 'drive' | 'github' | 'icloud';
  /** Reconnect, Drive: the saved connection to sign in again, repaired in place rather than duplicated. */
  reconnectRemote?: string;
  /** Reconnect, Drive: repair the EXISTING backup entry, never add one. REJECT to show why. */
  onReconnect?: (remoteName: string) => Promise<void>;
}

function normalizeRepoUrl(url: string): string {
  return url.trim().replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
}

export default function SyncSetupWizard({ initialType, existingBackends, onComplete, onClose, preselectedBackendId, preselectedBackendType, reconnectRemote, onReconnect }: SyncSetupWizardProps) {
  useEscClose(true, onClose);
  // Reused by Try again (see handleStartBackup).
  const createdRepo = useRef<{ name: string; url: string } | null>(null);
  // iCloud has no auth step, so a reconnect lands on 'prereqs'. So does Drive: its helper tool may be what is missing.
  const [step, setStep] = useState<WizardStep>(() => {
    if (preselectedBackendId && preselectedBackendType) {
      return preselectedBackendType === 'github' ? 'auth' : 'prereqs';
    }
    return initialType ? 'prereqs' : 'type';
  });
  const [backendType, setBackendType] = useState<BackendType | null>(
    preselectedBackendType ?? initialType ?? null
  );
  const [error, setError] = useState<string | null>(null);
  // Whether sign-in was actually on screen (it is skipped when already signed in): where Back goes.
  const sawAuth = useRef(step === 'auth');
  const stepRef = useRef(step);
  stepRef.current = step;

  const [label, setLabel] = useState(
    preselectedBackendType ? `My ${BACKEND_LABELS[preselectedBackendType]}` : ''
  );
  const [driveFolder, setDriveFolder] = useState('Claude');
  const [remoteName, setRemoteName] = useState<string | null>(null);
  const [ghUsername, setGhUsername] = useState<string | null>(null);
  const [repoMode, setRepoMode] = useState<'create' | 'existing'>('create');
  const [repoName, setRepoName] = useState('claude-sync');
  const [repoUrl, setRepoUrl] = useState('');
  const [icloudPath, setIcloudPath] = useState<string | null>(null);
  const [syncEnabled, setSyncEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  // One ref per step: useScrollFade must bind to the mounted element.
  const typeStepRef = useScrollFade<HTMLDivElement>();
  const configureStepRef = useScrollFade<HTMLDivElement>();

  const claude = (window as any).claude;

  // Back never targets the check page: it moves itself forward again. A reconnect has no choice of
  // backup to return to, so it closes.
  const leaveType = () => { if (preselectedBackendId) onClose(); else setStep('type'); };

  const selectType = useCallback((type: BackendType) => {
    setBackendType(type);
    setLabel(`My ${BACKEND_LABELS[type]}`);
    setStep('prereqs');
  }, []);

  if (step === 'type') {
    const types: { type: BackendType; desc: string }[] = [
      // backupTypeOffered hides kinds that cannot work on this platform (Drive tool missing, no iCloud client).
      ...(backupTypeOffered('drive')
        ? [{ type: 'drive' as BackendType, desc: 'Stores your data in a Google Drive folder. Works on any device.' }]
        : []),
      ...(backupTypeOffered('icloud')
        ? [{ type: 'icloud' as BackendType, desc: 'Stores your data in iCloud Drive. Best for Mac and iPhone users.' }]
        : []),
    ];

    return (
      <div className="flex flex-col h-full">
        <WizardHeader title="Add a backup" onClose={onClose} />
        <div ref={typeStepRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
          <div className="px-4 py-4 space-y-3">
          {/* Each choice is its own card with the service's logo. */}
          {types.map(({ type, desc }) => {
            const existing = existingBackends.filter(b => b.type === type).length;
            // Only Drive supports several accounts (one rclone remote each).
            const supportsMultiple = type === 'drive';
            const disabled = existing > 0 && !supportsMultiple;
            return (
              <button
                key={type}
                onClick={() => !disabled && selectType(type)}
                disabled={disabled}
                className={`w-full ${CARD_LEVEL_1} p-4 flex items-center gap-3 text-left transition-colors ${
                  disabled
                    ? 'opacity-50 cursor-not-allowed'
                    : 'hover:bg-inset cursor-pointer'
                }`}
              >
                <div className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 bg-inset text-fg">
                  <BackupLogo type={type} size={20} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-fg font-medium">{BACKEND_LABELS[type]}</div>
                  <div className="text-3xs text-fg-muted mt-0.5">{desc}</div>
                  {existing > 0 && (
                    <div className="text-3xs text-fg-muted mt-1">
                      {disabled
                        ? `Already connected — ${BACKEND_LABELS[type]} only supports one backup`
                        : `${existing} already connected`}
                    </div>
                  )}
                </div>
                {!disabled && (
                  <svg className="w-3.5 h-3.5 text-fg-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                  </svg>
                )}
              </button>
            );
          })}
          </div>
        </div>
      </div>
    );
  }

  if (step === 'prereqs' && backendType) {
    return (
      <PrereqCheckStep
        backendType={backendType}
        onAllReady={(prereqStatus) => {
          setRemoteName(prereqStatus.gdriveRemoteName);
          setGhUsername(prereqStatus.ghUsername);
          setIcloudPath(prereqStatus.icloudPath);
          // With Drive already connected, force auth so a fresh remote is picked and another account can sign in.
          const hasExistingDrive = existingBackends.some(b => b.type === 'drive');
          const needsAuth = (backendType === 'drive' && (!prereqStatus.gdriveConfigured || hasExistingDrive))
            || (backendType === 'github' && !prereqStatus.ghAuthenticated);
          sawAuth.current = needsAuth;
          setStep(needsAuth ? 'auth' : 'configure');
        }}
        onBack={leaveType}
        onClose={onClose}
      />
    );
  }

  if (step === 'auth' && backendType) {
    // Reconnect copy must steer to the SAME Google account.
    const isReconnect = !!preselectedBackendId;
    const isAdditionalDrive = !isReconnect
      && backendType === 'drive'
      && existingBackends.some(b => b.type === 'drive');
    return (
      <AuthStep
        backendType={backendType}
        isAdditionalDrive={isAdditionalDrive}
        isReconnect={isReconnect}
        existingRemote={isReconnect && backendType === 'drive' && onReconnect ? (reconnectRemote || 'gdrive') : undefined}
        onSuccess={async (authResult) => {
          // A Drive reconnect repairs the existing connection and entry, then closes: saving a new one leaves the broken one failing.
          if (isReconnect && backendType === 'drive' && onReconnect) {
            await onReconnect(authResult.remoteName || reconnectRemote || 'gdrive');
            onClose();
            return;
          }
          // Backed out while the browser was still open: a late success must not pull them forward.
          if (stepRef.current !== 'auth') return;
          if (backendType === 'drive') {
            setRemoteName(authResult.remoteName || 'gdrive');
          }
          if (backendType === 'github') {
            setGhUsername(authResult.username || null);
          }
          setStep('configure');
        }}
        onBack={leaveType}
        onClose={onClose}
      />
    );
  }

  if (step === 'configure' && backendType) {
    const handleStartBackup = async () => {
      setSaving(true);
      setError(null);

      try {
        let finalRepoUrl = repoUrl;

        // A repo this wizard already created under this name is reused, so Try again does not fail on "name exists".
        if (backendType === 'github' && repoMode === 'create') {
          const made = createdRepo.current?.name === repoName ? createdRepo.current.url : null;
          if (made) {
            finalRepoUrl = made;
          } else {
            const result = await claude.sync.setup.createRepo(repoName);
            if (!result.success) {
              setError(result.error || 'Failed to create repository');
              setSaving(false);
              return;
            }
            finalRepoUrl = result.repoUrl;
            if (result.repoUrl) createdRepo.current = { name: repoName, url: result.repoUrl };
          }
        }

        const config: Record<string, string> = {};
        if (backendType === 'drive') {
          config.DRIVE_ROOT = driveFolder;
          config.rcloneRemote = remoteName || 'gdrive';
        } else if (backendType === 'github') {
          config.PERSONAL_SYNC_REPO = finalRepoUrl || repoUrl;
        } else if (backendType === 'icloud') {
          config.ICLOUD_PATH = icloudPath || '';
        }

        await onComplete({ type: backendType, label, syncEnabled, config });

        onClose();
        return;
      } catch (e: unknown) {
        setError(plainMessage(e));
      }
      setSaving(false);
    };

    return (
      <div className="flex flex-col h-full">
        <WizardHeader
          title={`Set up ${BACKEND_LABELS[backendType]}`}
          onBack={() => { if (sawAuth.current) setStep('auth'); else leaveType(); }}
          onClose={onClose}
        />
        <div ref={configureStepRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
          <div className="px-4 py-4 space-y-4">
          {/* Fields sit in one labelled card with the main button under it (guide: nothing bare on a popup). */}
          <div>
          <SectionLabel className="mb-2">Your backup</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <FieldRow title="Name" hint="Just for you — to tell your backups apart.">
            <TextInput
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={`My ${BACKEND_LABELS[backendType]}`}
              aria-label="Name"
              className="w-full"
              autoFocus
            />
          </FieldRow>

          {backendType === 'drive' && (
            <FieldRow title="Folder in Google Drive" hint={`Made in your Drive if it isn't there yet: "${driveFolder || 'Claude'}".`}>
              <TextInput
                value={driveFolder}
                onChange={(e) => setDriveFolder(e.target.value)}
                placeholder="Claude"
                aria-label="Folder in Google Drive"
                className="w-full"
              />
            </FieldRow>
          )}

          {/* The Radio group only arrow-navigates when a Radio is focused, so the text boxes keep their keys. */}
          {backendType === 'github' && (
            <RadioGroup
              options={['create', 'existing']}
              value={repoMode}
              onChange={(m) => setRepoMode(m as 'create' | 'existing')}
              aria-label="Repository mode"
              className="space-y-3"
            >
              <div className="flex items-start gap-2 cursor-pointer" onClick={() => setRepoMode('create')}>
                <Radio
                  checked={repoMode === 'create'}
                  onChange={() => setRepoMode('create')}
                  tabIndex={repoMode === 'create' ? 0 : -1}
                  aria-label="Create a new private repository"
                  className="mt-0.5"
                />
                <div>
                  <div className="text-xs text-fg font-medium">Create a new private repository</div>
                  {repoMode === 'create' && (
                    <div className="mt-1.5">
                      {/* The box is outside the radio's label so clicking it does not flip the radio; aria-label names it. */}
                      <TextInput
                        value={repoName}
                        onChange={(e) => setRepoName(e.target.value)}
                        placeholder="claude-sync"
                        aria-label="New repository name"
                        className="w-full"
                      />
                      {ghUsername && (
                        <div className="text-3xs text-fg-muted mt-0.5">
                          This will be created as {ghUsername}/{repoName || 'claude-sync'}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-start gap-2 cursor-pointer" onClick={() => setRepoMode('existing')}>
                <Radio
                  checked={repoMode === 'existing'}
                  onChange={() => setRepoMode('existing')}
                  tabIndex={repoMode === 'existing' ? 0 : -1}
                  aria-label="Use an existing repository"
                  className="mt-0.5"
                />
                <div>
                  <div className="text-xs text-fg font-medium">Use an existing repository</div>
                  {repoMode === 'existing' && (
                    <div className="mt-1.5">
                      <TextInput
                        value={repoUrl}
                        onChange={(e) => setRepoUrl(e.target.value)}
                        placeholder="https://github.com/you/repo"
                        aria-label="Existing repository URL"
                        className="w-full"
                      />
                      <div className="text-3xs text-fg-muted mt-0.5">Paste the full URL of your private repository.</div>
                    </div>
                  )}
                </div>
              </div>
            </RadioGroup>
          )}

          {backendType === 'icloud' && icloudPath && (
            <SettingRow variant="item" title="Stored in iCloud Drive at" description={<span className="font-mono">{icloudPath}</span>} />
          )}

          <SettingRow
            variant="item"
            title="Back up automatically after changes"
            description="Turn off to back up only when you choose to."
            control={<Toggle checked={syncEnabled} onChange={setSyncEnabled} aria-label="Back up automatically after changes" />}
          />

          {(() => {
            const dupes = existingBackends.filter(b => b.type === backendType);
            let isDup = false;
            if (backendType === 'drive') {
              // Duplicate only if BOTH the rclone remote (account) and the folder match.
              const thisRemote = (remoteName || 'gdrive').toLowerCase();
              isDup = dupes.some(b =>
                (b.config.rcloneRemote || '').toLowerCase() === thisRemote &&
                (b.config.DRIVE_ROOT || '').toLowerCase() === driveFolder.trim().toLowerCase()
              );
            } else if (backendType === 'github') {
              const target = repoMode === 'existing' ? repoUrl : (ghUsername ? `https://github.com/${ghUsername}/${repoName}` : '');
              if (target.trim()) {
                const norm = normalizeRepoUrl(target);
                isDup = dupes.some(b => normalizeRepoUrl(b.config.PERSONAL_SYNC_REPO || '') === norm);
              }
            } else if (backendType === 'icloud' && icloudPath) {
              isDup = dupes.some(b => (b.config.ICLOUD_PATH || '') === icloudPath);
            }
            return isDup ? (
              <Callout tone="info">
                You already have a backup pointing to this exact destination (same account and folder). Adding another is safe, but it only repeats what that one does. If you meant a different account, go back and sign in to that one first.
              </Callout>
            ) : null;
          })()}
          </div>
          </div>

          {/* Shown only while the fields are complete; otherwise the disabled button comes back. */}
          {error && !saving && label.trim() && !(backendType === 'github' && repoMode === 'existing' && !repoUrl.trim()) ? (
            <ErrorState mode="recoverable" message={error} onRetry={() => void handleStartBackup()} />
          ) : (
          <Button
            size="lg"
            onClick={handleStartBackup}
            disabled={!label.trim() || saving || (backendType === 'github' && repoMode === 'existing' && !repoUrl.trim())}
            className="w-full"
          >
            {/* Setup takes seconds; a disabled button with no motion reads as hung. */}
            {saving && (
              <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
            )}
            {saving ? 'Setting up...' : 'Start backup'}
          </Button>
          )}
          </div>
        </div>
      </div>
    );
  }

  return null;
}

function PrereqCheckStep({
  backendType,
  onAllReady,
  onBack,
  onClose,
}: {
  backendType: BackendType;
  onAllReady: (prereqs: PrereqStatus) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const [prereqs, setPrereqs] = useState<PrereqStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [installDetails, setInstallDetails] = useState<string | undefined>();
  const [checkError, setCheckError] = useState<string | null>(null);
  const claude = (window as any).claude;
  const bodyRef = useScrollFade<HTMLDivElement>();
  // A new function every render: held in a ref, or each status push would rerun the check and wipe an install error.
  const onAllReadyRef = useRef(onAllReady);
  onAllReadyRef.current = onAllReady;

  const runCheck = useCallback(async () => {
    setChecking(true);
    setInstallError(null);
    setCheckError(null);
    try {
      const result = await claude.sync.setup.checkPrereqs(backendType);
      setPrereqs(result);

      if (backendType === 'drive' && result.rcloneInstalled) {
        onAllReadyRef.current(result);
      } else if (backendType === 'github' && result.ghInstalled) {
        onAllReadyRef.current(result);
      } else if (backendType === 'icloud') {
        if (result.icloudPath) {
          onAllReadyRef.current(result);
        }
      }
    } catch (e: unknown) {
      // Never an empty page: a Drive reconnect goes through here too.
      setCheckError(plainMessage(e));
    }
    setChecking(false);
  }, [backendType, claude]);

  useEffect(() => { runCheck(); }, [runCheck]);

  const handleInstall = async () => {
    setInstalling(true);
    setInstallError(null);
    setInstallDetails(undefined);
    try {
      const result = await claude.sync.setup.installRclone();
      if (result.success) {
        await runCheck();
      } else {
        setInstallError(result.error || 'Installation failed');
        setInstallDetails(result.details);
      }
    } catch (e: unknown) {
      setInstallError(plainMessage(e, 'Installation failed'));
    }
    setInstalling(false);
  };

  const needsRclone = backendType === 'drive' && prereqs && !prereqs.rcloneInstalled;
  const needsGh = backendType === 'github' && prereqs && !prereqs.ghInstalled;
  const icloudMissing = backendType === 'icloud' && prereqs && !prereqs.icloudPath;

  return (
    <div className="flex flex-col h-full">
      <WizardHeader title="Checking setup" onBack={onBack} onClose={onClose} />
      <div ref={bodyRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
        <div className="px-4 py-4 space-y-4">

        {/* One labelled card of rows, each with a status pill. */}
        <div>
        <SectionLabel className="mb-2">What this needs</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        {backendType === 'drive' && (<>
          <PrereqRow label="Cloud sync tool" status={checking ? 'checking' : prereqs?.rcloneInstalled ? 'ready' : 'missing'} />
          <PrereqRow label="Google account connected" status={checking ? 'checking' : prereqs?.gdriveConfigured ? 'ready' : 'missing'} />
        </>)}
        {backendType === 'github' && (<>
          <PrereqRow label="GitHub tools" status={checking ? 'checking' : prereqs?.ghInstalled ? 'ready' : 'missing'} />
          <PrereqRow label="Signed in to GitHub" status={checking ? 'checking' : prereqs?.ghAuthenticated ? 'ready' : 'missing'} />
        </>)}
        {backendType === 'icloud' && (
          <PrereqRow label="iCloud Drive found" status={checking ? 'checking' : prereqs?.icloudPath ? 'ready' : 'missing'} />
        )}

        {needsRclone && !checking && (
          <div className="pt-1 space-y-2">
            <p className="text-2xs text-fg-muted">
              YouCoded needs a small helper tool to connect to Google Drive. Installing it usually takes about a minute.
            </p>
            {/* Hidden once install failed: the error box has Try again. */}
            {!installError && (
              <Button size="lg" className="w-full" onClick={handleInstall} disabled={installing}>
                {installing && (
                  <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
                )}
                {installing ? 'Installing…' : 'Install now'}
              </Button>
            )}
          </div>
        )}

        {needsGh && !checking && (
          <GhInstallHelp onRecheck={runCheck} />
        )}

        {icloudMissing && !checking && (
          <IcloudMissingHelp onRecheck={runCheck} />
        )}

        {checkError && (
          <ErrorState mode="recoverable" message="Couldn't check what's already set up." details={checkError} onRetry={() => void runCheck()} />
        )}

        {installError && (
          <ErrorState mode="recoverable" message={installError} details={installDetails} onRetry={() => void handleInstall()}
            moreActions={[{ label: 'Install manually', onClick: () => claude.openExternal('https://rclone.org/install/') }]} />
        )}
        </div>
        </div>
        </div>
      </div>
    </div>
  );
}

function IcloudMissingHelp({ onRecheck }: { onRecheck: () => void }) {
  const claude = (window as any).claude;
  const os: DesktopOS = checkIsAndroid() ? 'other' : detectDesktopOS();
  return (
    <div className="pt-2 space-y-2">
      <div className="text-2xs text-fg-dim">
        iCloud Drive wasn't found on this computer.
      </div>
      {os === 'mac' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>On macOS, enable it in <span className="text-fg-dim">System Settings &gt; Apple ID &gt; iCloud &gt; iCloud Drive</span>.</div>
          <div>Make sure iCloud Drive is turned on and has finished its first sync, then check again.</div>
        </div>
      )}
      {os === 'windows' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>On Windows, iCloud isn't built in — you need to install <span className="text-fg-dim">iCloud for Windows</span> from the Microsoft Store or Apple's website.</div>
          <div className="flex flex-wrap gap-2 pt-1">
            <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://apps.microsoft.com/detail/9PKTQ5699M62')}>
              Microsoft Store
            </button>
            <span className="text-fg-muted">or</span>
            <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://www.apple.com/icloud/setup/pc.html')}>
              apple.com/icloud
            </button>
          </div>
          <div>After installing, sign in with your Apple ID and enable iCloud Drive. Then come back and tap "Check again".</div>
        </div>
      )}
      {os === 'linux' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>iCloud Drive isn't officially supported on Linux — Apple doesn't provide a client.</div>
          <div>Use <span className="text-fg-dim">Google Drive</span> or <span className="text-fg-dim">GitHub</span> for backup on this computer instead.</div>
        </div>
      )}
      {os === 'other' && (
        <div className="text-3xs text-fg-muted">
          Couldn't detect your operating system. iCloud Drive works best on macOS and Windows. If you're on Linux, try Google Drive or GitHub instead.
        </div>
      )}
      {os !== 'linux' && (
        <Button variant="secondary" className="w-full" onClick={onRecheck}>
          Check again
        </Button>
      )}
    </div>
  );
}

function GhInstallHelp({ onRecheck }: { onRecheck: () => void }) {
  const claude = (window as any).claude;
  const os: DesktopOS = checkIsAndroid() ? 'other' : detectDesktopOS();
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  // The app installs gh itself; manual per-OS steps show only after that fails, so non-developers need no terminal.
  const handleInstallGh = async () => {
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await claude.github.installGh();
      if (result.ok) {
        await onRecheck();
      } else if (result.restartRequired) {
        // Windows: this process's PATH predates gh, so a restart is needed.
        setInstallError(
          result.error ||
            "GitHub CLI was installed, but this app can't see it yet. Quit and reopen YouCoded, then tap Check again.",
        );
      } else {
        setInstallError(result.error || 'Installation failed');
      }
    } catch (e: any) {
      setInstallError(e?.message || 'Installation failed');
    }
    setInstalling(false);
  };

  // Android has no prerequisite installer.
  const canAutoInstall = !checkIsAndroid();

  return (
    <div className="pt-2 space-y-2">
      <div className="text-2xs text-fg-dim">
        YouCoded needs GitHub's command-line tool (gh) to connect your account.
      </div>

      {canAutoInstall && !installError && (
        <div className="space-y-2">
          <Button size="lg" className="w-full" onClick={handleInstallGh} disabled={installing}>
            {installing && (
              <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
            )}
            {installing ? 'Installing...' : 'Install now'}
          </Button>
          <div className="text-3xs text-fg-muted">This usually takes about a minute.</div>
        </div>
      )}

      {installError && (
        <FieldError as="div">
          Couldn't install it automatically: {installError}
        </FieldError>
      )}

      {(installError || !canAutoInstall) && os === 'mac' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>On macOS, the easiest way is Homebrew. In Terminal, run:</div>
          <div className={`font-mono text-fg-dim ${CARD_LEVEL_2} px-2 py-1`}>brew install gh</div>
          <div>No Homebrew? Download the installer from <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://cli.github.com')}>cli.github.com</button>.</div>
        </div>
      )}
      {(installError || !canAutoInstall) && os === 'windows' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>On Windows, download the installer from <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://cli.github.com')}>cli.github.com</button>.</div>
          <div>Or, if you use winget, open PowerShell and run:</div>
          <div className={`font-mono text-fg-dim ${CARD_LEVEL_2} px-2 py-1`}>winget install GitHub.cli</div>
        </div>
      )}
      {(installError || !canAutoInstall) && os === 'linux' && (
        <div className="text-3xs text-fg-muted space-y-1">
          <div>On Linux, install with your package manager:</div>
          <div className={`font-mono text-fg-dim ${CARD_LEVEL_2} px-2 py-1`}>sudo apt install gh  # Debian/Ubuntu</div>
          <div className={`font-mono text-fg-dim ${CARD_LEVEL_2} px-2 py-1`}>sudo dnf install gh  # Fedora</div>
          <div>Full instructions: <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://github.com/cli/cli/blob/trunk/docs/install_linux.md')}>install guide</button>.</div>
        </div>
      )}
      {(installError || !canAutoInstall) && os === 'other' && (
        <div className="text-3xs text-fg-muted">
          Install from <button className="text-accent underline link-control" onClick={() => claude.openExternal('https://cli.github.com')}>cli.github.com</button>, then come back and tap "Check again".
        </div>
      )}
      {(installError || !canAutoInstall) && (
        <div className="text-3xs text-fg-muted">After installing, come back and tap "Check again".</div>
      )}
      <Button variant="secondary" className="w-full" onClick={onRecheck}>
        Check again
      </Button>
    </div>
  );
}

function PrereqRow({ label, status }: { label: string; status: 'checking' | 'ready' | 'missing' }) {
  return (
    <SettingRow
      variant="item"
      title={label}
      control={status === 'checking' ? <Pill>Checking…</Pill>
        : status === 'ready' ? <Pill tone="ok">Ready</Pill>
        : <Pill tone="warning">Needed</Pill>}
    />
  );
}

// Used only when sign-in gave no reason: never guess one.
const SIGN_IN_NO_REASON = "The sign-in didn't finish.";

function AuthStep({
  backendType,
  isAdditionalDrive = false,
  isReconnect = false,
  existingRemote,
  onSuccess,
  onBack,
  onClose,
}: {
  backendType: BackendType;
  isAdditionalDrive?: boolean;
  // "Fix it" reconnect: ask for the SAME account, not the second-Drive copy.
  isReconnect?: boolean;
  existingRemote?: string;
  onSuccess: (result: { remoteName?: string; username?: string }) => void | Promise<void>;
  onBack: () => void;
  onClose: () => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<string | undefined>();
  const claude = (window as any).claude;
  // From a phone or browser the computer opens the sign-in window, so nothing appears here.
  const fromAway = isRemoteMode();

  const handleAuth = async () => {
    setWaiting(true);
    setError(null);
    setDetails(undefined);

    try {
      if (backendType === 'drive') {
        const result = await claude.sync.setup.authGdrive(existingRemote);
        if (result.success) {
          await onSuccess({ remoteName: result.remoteName });
        } else {
          setError(result.error || SIGN_IN_NO_REASON);
          setDetails(result.details);
        }
      } else if (backendType === 'github') {
        const result = await claude.sync.setup.authGithub();
        if (result.success) {
          onSuccess({ username: result.username });
        } else {
          setError(result.error || SIGN_IN_NO_REASON);
          setDetails(result.details);
        }
      }
    } catch (e: any) {
      setError(plainMessage(e, SIGN_IN_NO_REASON));
    }
    setWaiting(false);
  };

  const title = backendType === 'drive'
    ? (isReconnect ? 'Reconnect Google Drive'
       : isAdditionalDrive ? 'Connect another Google account'
       : 'Connect your Google account')
    : (isReconnect ? 'Reconnect to GitHub' : 'Sign in to GitHub');
  const buttonLabel = backendType === 'drive'
    ? (isReconnect ? 'Reconnect to Google' : 'Connect to Google')
    : (isReconnect ? 'Reconnect to GitHub' : 'Sign in to GitHub');

  return (
    <div className="flex flex-col h-full">
      <WizardHeader title={title} onBack={onBack} onClose={onClose} />
      {/* Laid out as Settings → Account's sign-in card. Waiting and failure replace the button. */}
      <div className="flex-1 px-4 py-4 space-y-4">
        <div>
          <SectionLabel className="mb-2">{backendType === 'drive' ? 'Google account' : 'GitHub account'}</SectionLabel>
          <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
            <p className="text-xs text-fg-2">
              {fromAway
                ? 'A sign-in window opens on your computer. Finish there — this page updates by itself.'
                : 'A browser window opens for you to sign in. Come back here afterwards — this page updates by itself.'}
            </p>
            {isReconnect && backendType === 'drive' && (
              <Callout tone="warning">
                Sign in with the <strong>same Google account</strong> you connected before. A different account would start a new backup instead of continuing this one.
              </Callout>
            )}
            {isAdditionalDrive && (
              <Callout tone="warning">
                Pick the <strong>other</strong> Google account (work, personal or school) in the browser — not the one you already connected. You may need to sign out of Google in your browser first, or use a private window.
              </Callout>
            )}
            {waiting ? (
              <LoadingState variant="inline" verb="Waiting for" what={fromAway ? 'you to finish signing in on your computer' : 'you to finish signing in, in your browser'} />
            ) : error ? (
              <ErrorState mode="recoverable" variant="inline" message={error} details={details} onRetry={() => void handleAuth()} />
            ) : (
              <Button size="lg" className="w-full" onClick={handleAuth}>
                {buttonLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
