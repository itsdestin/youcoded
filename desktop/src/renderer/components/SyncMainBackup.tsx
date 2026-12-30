// Backup & sync → Main backup: the cross-device sync card (on/off, its state, devices, projects, conversations).
import { useCallback, useEffect, useRef, useState } from 'react';
import { plainMessage } from '../utils/ipc-error';
import type { PastSession } from '../../shared/types';
import { timeAgo } from './sync-additional-summary';
import { relativeMs } from './device-activity-label';
import { latestUnresolvedError, deriveSyncBoxState, oversizeNotice, type SyncStatusData } from './sync-dot-state';
import { summarizeSpaceSyncError } from './sync-space-error-summary';
import { DevicesTab, type DeviceRow } from './SyncDevicesTab';
import type { SyncStatus } from './sync-backup-types';
import type { FailAction } from './use-sync-action-failure';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, ErrorState, SectionLabel, Toggle } from './ui';
import { rowForChat } from '../../shared/chat-identity';

// Survives popup openings so the Conversations count does not flash 0.
let conversationsCache: PastSession[] | null = null;

/** The card's state, held by the popup: it starts loading as the popup opens and survives a visit to the wizard. */
export function useMainBackup(failAction: FailAction, clearFailure: () => void) {
  const claude = (window as any).claude;
  // Which count tab's list shows below the header.
  const [countTab, setCountTab] = useState<'dev' | 'proj' | 'conv'>('dev');
  // null = not loaded; the count tab and its list share one fetch.
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [devicesFailed, setDevicesFailed] = useState(false);
  // For the Conversations count and list (there is no count call). Seeded from the module cache; null means never
  // loaded.
  const [conversations, setConversations] = useState<PastSession[] | null>(conversationsCache);
  // spacesStatus has no live in-progress signal, so track our own syncNow().
  const [spacesSyncing, setSpacesSyncing] = useState(false);
  // Cross-device sync spaces, separate from the backups. Refetched on every engine event.
  // null = not read yet: the card says it is checking, never "off".
  const [spacesStatus, setSpacesStatus] = useState<any>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  // Error from the enable toggle itself; shown where engine errors are.
  const [spacesError, setSpacesError] = useState<string | null>(null);
  // The first enable creates GitHub repos and takes seconds. The direction is kept so "Setting up…" shows only for an
  // enable.
  const [enabling, setEnabling] = useState<false | 'on' | 'off'>(false);
  // GitHub sign-in state. "Connect GitHub…" follows github:status, never a parse of the engine's error strings.
  const [githubStatus, setGithubStatus] = useState<{ installed: boolean; authed: boolean; login?: string } | null>(null);
  const [showConnectGithub, setShowConnectGithub] = useState(false);
  // An enable that failed on GitHub is re-run after a successful connect.
  const wasMidEnableRef = useRef(false);
  // A ref so handleGithubConnected can call it (defined below) without a stale closure.
  const handleSpacesEnableRef = useRef<((enabled: boolean) => Promise<void>) | null>(null);
  // A ref for the same reason.
  const spacesEnabledRef = useRef(false);
  useEffect(() => { spacesEnabledRef.current = !!spacesStatus?.enabled; }, [spacesStatus]);

  const [showSyncDetails, setShowSyncDetails] = useState(false);
  // Load sync-spaces status now and on every engine event. A later failure keeps the last answer on screen.
  const refreshSpacesStatus = useCallback(async () => {
    try { setSpacesStatus(await (window as any).claude.syncSpaces.status()); setStatusError(null); }
    catch (e) { setStatusError(plainMessage(e)); }
  }, []);
  useEffect(() => {
    void refreshSpacesStatus();
    const off = (window as any).claude.syncSpaces.onEvent?.(() => { void refreshSpacesStatus(); });
    return () => { off?.(); };
  }, [refreshSpacesStatus]);

  // No handler on older shims: unknown, so no affordance.
  const refreshGithubStatus = useCallback(async () => {
    const fn = (window as any).claude?.github?.status;
    if (typeof fn !== 'function') { setGithubStatus(null); return; }
    try { setGithubStatus(await fn()); } catch { setGithubStatus(null); }
  }, []);
  useEffect(() => { void refreshGithubStatus(); }, [refreshGithubStatus]);

  // After a connect: refresh both statuses, and re-run an enable that failed on GitHub.
  const handleGithubConnected = useCallback(async () => {
    await refreshGithubStatus();
    if (wasMidEnableRef.current) {
      wasMidEnableRef.current = false;
      await handleSpacesEnableRef.current?.(true);
      return;
    }
    // Sync already on (an expired token): sync at once so the header heals now rather than at the next poll. The ref
    // avoids a stale closure.
    if (spacesEnabledRef.current) {
      setSpacesError(null);
      try { await (window as any).claude?.syncSpaces?.syncNow?.(); } catch { /* error events surface it */ }
    }
  }, [refreshGithubStatus]);

  // On rejection show the message and re-fetch, so the checkbox reflects reality.
  const handleSpacesEnable = useCallback(async (enabled: boolean) => {
    // Without GitHub, open the connect flow instead of letting enable fail. Read fresh: the post-connect resume re-
    // enters through a stale closure and would reopen the modal. No handler: skip.
    if (enabled) {
      const statusFn = (window as any).claude?.github?.status;
      const gs = typeof statusFn === 'function' ? await statusFn().catch(() => null) : null;
      if (gs) setGithubStatus(gs);
      // Gate on `authed` only: a stored token with no gh CLI works. A missing CLI is handled inside the modal.
      if (gs && !gs.authed) {
        wasMidEnableRef.current = true;
        setShowConnectGithub(true);
        return;
      }
    }
    setEnabling(enabled ? 'on' : 'off');
    try {
      const status = await claude.syncSpaces.enable(enabled);
      setSpacesStatus(status);
      setSpacesError(null);
      // enable() does not reject on provisioning failures, so check for a space with no remote and arm the same
      // connect-then-resume recovery.
      const unprovisioned = enabled && ((status?.spaces ?? []) as any[])
        .some((s) => s.state !== 'stopped' && !s.remote);
      wasMidEnableRef.current = unprovisioned;
      if (unprovisioned) await refreshGithubStatus();
    } catch (err: any) {
      // plainMessage: a refusal from the phone's bridge arrives as
      // "remote-unsupported: syncspaces:enable"; the user reads the sentence, not the id.
      setSpacesError(plainMessage(err));
      // A later GitHub connect re-runs this enable.
      if (enabled) wasMidEnableRef.current = true;
      await refreshSpacesStatus();
      // Often a GitHub problem, so keep "Connect GitHub…" accurate.
      await refreshGithubStatus();
    }
    setEnabling(false);
  }, [claude, refreshSpacesStatus, refreshGithubStatus]);
  useEffect(() => { handleSpacesEnableRef.current = handleSpacesEnable; }, [handleSpacesEnable]);

  // A screen without the handler gets an empty list. Returns the list too: handleRemoveDevice checks the fresh one.
  const loadDevices = useCallback(async (): Promise<DeviceRow[] | null> => {
    const fn = (window as any).claude?.syncSpaces?.listDevices;
    if (typeof fn !== 'function') { setDevices([]); return []; }
    try {
      const list = await fn();
      // A handler can exist and still answer { ok:false } rather than a list, which would crash .map().
      const rows = Array.isArray(list) ? list : [];
      setDevices(rows);
      setDevicesFailed(false);
      return rows;
    } catch (e) {
      // Keep what is on screen: a failed refresh is not an empty list.
      console.warn('[sync] device list could not be read:', e);
      setDevicesFailed(true);
      return null;
    }
  }, []);
  const handleRenameDevice = useCallback(async (id: string, name: string) => {
    const fn = (window as any).claude?.syncSpaces?.renameDevice;
    if (typeof fn !== 'function') return;
    try {
      const res = await fn(id, name);
      // A failed rename answers { ok:false }.
      if (res && res.ok === false) failAction("Couldn't rename this device", res.error ? { message: res.error } : '', () => { void handleRenameDevice(id, name); });
      else clearFailure();
    } catch (e) { failAction("Couldn't rename this device", e, () => { void handleRenameDevice(id, name); }); }
    await loadDevices(); // re-fetch so the fold-on-read authoritative name is shown
  }, [loadDevices, failAction, clearFailure]);
  // Returns a plain-words failure note, or null on success; handlers answer { ok:false } rather than throwing.
  const handleRemoveDevice = useCallback(async (id: string): Promise<string | null> => {
    const fn = window.claude?.syncSpaces?.removeDevice;
    if (typeof fn !== 'function') return 'Removing devices is not available here.';
    let res: { ok?: boolean; error?: string } | undefined;
    try {
      res = await fn(id);
    } catch (e) {
      await loadDevices();
      return e instanceof Error ? e.message : 'Could not remove this device.';
    }
    // Re-fetch first so a refused remove doesn't lie about the list.
    const after = await loadDevices();
    // The handler's own reason if any; never guess one.
    if (!res?.ok) return res?.error || 'Could not remove this device.';
    // ok:true is not proof: a peer's sync can bring the row back. Trust the refetched list, and claim no cause.
    // A list that could not be re-read proves nothing either way.
    if (after === null) return 'Couldn\u2019t refresh the list to check that this device is gone.';
    if (after.some(d => d.id === id)) return 'This device is still listed. The remove did not take.';
    return null;
  }, [loadDevices]);
  // Also on flipping sync on: first enable provisions the space behind the registry.
  useEffect(() => { void loadDevices(); }, [loadDevices, spacesStatus?.enabled]);

  // session.browse() can be slow, so fire-and-forget.
  useEffect(() => {
    (async () => {
      try {
        const list = await claude.session?.browse?.();
        const fresh = Array.isArray(list) ? list : [];
        // For the next popup open.
        conversationsCache = fresh;
        setConversations(fresh);
      } catch {
        // Keep the last-known list on failure; [] only if nothing was ever loaded.
        setConversations(conversationsCache ?? []);
      }
    })();
  }, [claude]);

  // Shows "Syncing…" while syncNow() runs; a rejection goes to the same error slot.
  const runSpacesSyncNow = useCallback(() => {
    setSpacesSyncing(true);
    // Clear the previous error first, or a successful retry would still read "Couldn't sync".
    setSpacesError(null);
    void (window as any).claude.syncSpaces.syncNow()
      .catch((err: any) => setSpacesError(plainMessage(err)))
      .finally(() => setSpacesSyncing(false));
  }, []);

  // Events shown to the user: `hub-status` feeds the instant-sync line and `projects-changed` only refreshes lists.
  const visibleSpaceEvents = ((spacesStatus?.recentEvents ?? []) as any[])
    .filter(e => e.type !== 'hub-status' && e.type !== 'projects-changed');

  return {
    spacesStatus, statusError, refreshSpacesStatus, spacesError, githubStatus, enabling, spacesSyncing, showConnectGithub, setShowConnectGithub,
    showSyncDetails, setShowSyncDetails, countTab, setCountTab, devices, devicesFailed, loadDevices, conversations, visibleSpaceEvents,
    handleGithubConnected, handleSpacesEnable, handleRenameDevice, handleRemoveDevice, runSpacesSyncNow,
  };
}

export function SyncMainBackup({ main, status }: { main: ReturnType<typeof useMainBackup>; status: SyncStatus | null }) {
  const {
    spacesStatus, statusError, refreshSpacesStatus, spacesError, githubStatus, enabling, spacesSyncing, setShowConnectGithub, showSyncDetails,
    setShowSyncDetails, countTab, setCountTab, devices, devicesFailed, loadDevices, conversations, visibleSpaceEvents,
    handleSpacesEnable, handleRenameDevice, handleRemoveDevice, runSpacesSyncNow,
  } = main;
  // An error counts only until a later 'synced' for the same space (sync-dot-state.ts).
  const engineError = latestUnresolvedError(spacesStatus as unknown as SyncStatusData | null);
  const errorMsg = spacesError ?? engineError?.message;
  const enabled = !!spacesStatus?.enabled;
  const githubUnauthed = !!(githubStatus && !githubStatus.authed);
  // An expired token still reads as signed in to github:status; only the engine's error code shows it stopped
  // working.
  const authError = engineError?.errorCode === 'github-auth';
  const login = githubStatus?.login;

  // One header state from the pinned ladder (sync-dot-state.ts). Green needs evidence: every space provisioned and a
  // first real sync done.
  const hk = deriveSyncBoxState({
    pendingEnable: enabling === 'on',
    enabled,
    hasError: !!errorMsg,
    githubUnauthed,
    spaces: (spacesStatus?.spaces ?? []) as SyncStatusData['spaces'],
    syncing: spacesSyncing,
  });

  const unread = !spacesStatus && !enabling;

  const dot =
    unread ? 'bg-fg-muted/40' :
    hk === 'setup' ? 'bg-blue-400 animate-pulse' :
    hk === 'off' ? 'bg-fg-muted/40' :
    hk === 'waiting-github' ? 'bg-amber-700' :
    hk === 'error' ? 'bg-red-500' :
    hk === 'hydrating' ? 'bg-blue-400 animate-pulse' :
    hk === 'syncing' ? 'bg-blue-400 animate-pulse' :
    'bg-green-400';

  const title =
    unread ? 'Checking…' :
    hk === 'setup' ? 'Setting up…' :
    hk === 'off' ? 'Backup & sync is off' :
    hk === 'waiting-github' ? 'Waiting on GitHub' :
    hk === 'error' ? "Couldn't sync" :
    hk === 'hydrating' ? 'Downloading your synced data…' :
    hk === 'syncing' ? 'Syncing…' :
    'All synced';

  // lastSyncEpoch (seconds) is the only relative time we have.
  const instant =
    spacesStatus?.syncHub === 'connected' ? 'instant sync on' :
    (spacesStatus?.syncHub && spacesStatus.syncHub !== 'off') ? 'reconnecting' : null;
  const lastRel = status?.lastSyncEpoch ? timeAgo(status.lastSyncEpoch) : null;
  const syncedSub = ['GitHub', login, instant, lastRel].filter(Boolean).join(' · ');
  const syncingSub = ['GitHub', login].filter(Boolean).join(' · ');

  // The raw error is git output: show a plain summary and keep the raw text behind "Show details" (docs/error-
  // message-standards.md).
  const errorSummary = errorMsg ? summarizeSpaceSyncError(errorMsg as string, engineError?.errorCode) : null;
  const sub =
    unread ? '' :
    hk === 'setup' ? 'Creating your private repositories — a few seconds.' :
    hk === 'off' ? 'Turn on to back up and sync across your devices' :
    hk === 'waiting-github' ? 'Connect your account to start syncing' :
    // The header stays an ordinary row; the problem goes in the danger box below, in grey text.
    hk === 'error' ? syncingSub :
    // A first pull can take minutes, so say so.
    hk === 'hydrating' ? 'This can take a few minutes on first sync.' :
    hk === 'syncing' ? syncingSub :
    syncedSub;

  // An enable that failed for a non-GitHub reason collapses to 'off'; show its error in the same danger box.
  const offError = hk === 'off' && errorSummary ? errorSummary.summary : null;
  // The one problem sentence the danger box shows, if any.
  const problem = hk === 'error'
    ? (errorSummary?.summary ?? 'Sync hit an unexpected problem.')
    : offError;

  // The pending direction while a toggle is in flight, else the real state.
  const toggleOn = enabling ? enabling === 'on' : enabled;

  // Count tabs only when enabled & healthy (not off/setup/error/waiting).
  const showTabs = hk === 'synced' || hk === 'syncing';
  // No number over a list that could not be read: "0 Devices" would claim it is empty.
  const devCount = devicesFailed && !devices ? null : devices?.length ?? 0;
  const projCount = ((spacesStatus?.spaces ?? []) as any[]).filter(s => s.kind === 'project').length;
  const convCount = conversations?.length ?? 0;
  const tabDefs = [
    { key: 'dev' as const, count: devCount, word: devCount === 1 ? 'Device' : 'Devices' },
    { key: 'proj' as const, count: projCount, word: projCount === 1 ? 'Project' : 'Projects' },
    { key: 'conv' as const, count: convCount, word: convCount === 1 ? 'Conversation' : 'Conversations' },
  ];

  // Only the not-yet-connected state has a row here; error buttons are in the box.
  const cta =
    hk === 'waiting-github' ? (
      <Button size="sm" onClick={() => setShowConnectGithub(true)}>
        Connect GitHub…
      </Button>
    ) : null;

  // The problem's own buttons sit inside its box: outlined first, the filled Try again last (far right).
  const errorActions = problem ? (
    <>
      <Button
        variant="secondary"
        size="sm"
        aria-expanded={showSyncDetails}
        onClick={() => setShowSyncDetails((v) => !v)}
      >
        {showSyncDetails ? 'Hide details' : 'Show details'}
      </Button>
      {/* Offered only for the coded 'github-auth' error: sync can run on the system's own gh login while github
          reads signed out. */}
      {hk === 'error' && authError && (
        <Button variant="secondary" size="sm" onClick={() => setShowConnectGithub(true)}>
          Connect GitHub…
        </Button>
      )}
      {/* Try again reuses syncNow()'s error routing. */}
      {hk === 'error' && (
        <Button size="sm" onClick={runSpacesSyncNow}>
          Try again
        </Button>
      )}
    </>
  ) : null;

  const conflict = enabled && visibleSpaceEvents.some((e: any) => e.type === 'conflict');
  // The copies this run made: a warning that names no file cannot be acted on. A chat's copy goes by its title.
  const conflictNames = [...new Set(visibleSpaceEvents.flatMap((e: any) => (e.type === 'conflict' ? (e.copies ?? []) as string[] : [])))]
    .map(rel => {
      const chat = (rel.replace(/\\/g, '/').split('/').pop() ?? '').match(/^(.*?)( \(from .*\))\.jsonl?$/);
      const title = chat && rowForChat(conversations ?? [], chat[1])?.name;
      return title ? `${title}${chat[2]}` : rel;
    });
  const notice = enabled ? [...visibleSpaceEvents].reverse().find((e: any) => e.type === 'notice') : null;
  // Named by conversation title when the file is a known transcript, else by path.
  const oversizeLine = enabled ? oversizeNotice(spacesStatus as unknown as SyncStatusData | null) : null;
  const oversizeNames = ((spacesStatus?.oversize ?? []) as Array<{ files: string[] }>)
    .flatMap(o => o.files)
    .map(f => {
      const id = f.replace(/\\/g, '/').split('/').pop()?.replace(/\.jsonl?$/, '');
      return rowForChat(conversations ?? [], id)?.name ?? f;
    });

  // A level-1 card like the others.
  return (<div>
    <SectionLabel className="mb-2">Main backup</SectionLabel>{/* A label, never a card, first under the title. */}
    <div className={`${CARD_LEVEL_1} overflow-hidden`}>
      <div className="p-3 space-y-2.5">
        {unread && statusError ? (
          <ErrorState mode="recoverable" message="Couldn't check whether sync is on." details={statusError} onRetry={() => void refreshSpacesStatus()} />
        ) : (
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex items-start gap-2.5">
            <div className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${dot}`} />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-fg">{title}</div>
              <div className="text-2xs mt-0.5 leading-relaxed text-fg-muted">{sub}</div>
            </div>
          </div>
          {/* onChange passes the next value; `checked` is the pending direction, else enabled. */}
          <Toggle
            checked={toggleOn}
            onChange={(next) => void handleSpacesEnable(next)}
            disabled={!!enabling || unread}
            className="mt-0.5"
            title={unread ? 'Checking cross-device sync' : enabled ? 'Cross-device sync on — click to turn off' : 'Cross-device sync off — click to turn on'}
          />
        </div>
        )}
        {/* Same box, no divider. */}
        {cta && (
          <div className="flex items-center justify-end gap-2">{cta}</div>
        )}
        {/* The problem is the same tinted box as other warnings, with its buttons inside; raw text opens under the
            sentence so the buttons never move. */}
        {problem && (
          <Callout tone="danger" actions={errorActions}>
            {problem}
            {showSyncDetails && errorMsg && (
              <pre className="mt-1.5 text-3xs leading-relaxed text-fg-dim whitespace-pre-wrap break-words max-h-32 overflow-y-auto scroll-mask">{errorMsg as string}</pre>
            )}
          </Callout>
        )}
        {/* Count tabs + list, when enabled and healthy. */}
        {showTabs && (
          <div className="space-y-2">
            <div
              role="tablist"
              aria-label="Synced content"
              // flex-wrap so the third pill cannot run off the card on a phone.
              className="flex flex-wrap gap-2 max-sm:gap-1.5"
              onKeyDown={(e) => {
                // Left/Right arrow roving between the three pills.
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const order = ['dev', 'proj', 'conv'] as const;
                const i = order.indexOf(countTab);
                const ni = e.key === 'ArrowRight' ? (i + 1) % 3 : (i + 2) % 3;
                setCountTab(order[ni]);
                (e.currentTarget.children[ni] as HTMLElement)?.focus();
              }}
            >
              {tabDefs.map(t => {
                const active = countTab === t.key;
                return (
                  <button
                    key={t.key}
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    onClick={() => setCountTab(t.key)}
                    className={`inline-flex items-baseline gap-1.5 rounded-full px-3 py-1 text-2xs transition-colors ${active ? 'bg-accent text-on-accent border border-accent' : 'bg-inset border border-edge-dim text-fg-dim hover:text-fg-2'}`}
                  >
                    {t.count !== null && <span className="font-bold text-xs">{t.count}</span>}{t.count !== null && ' '}{t.word}
                  </button>
                );
              })}
            </div>
            <div role="tabpanel">
              {countTab === 'dev' && <DevicesTab devices={devices} loadFailed={devicesFailed} onReload={() => void loadDevices()} onRename={handleRenameDevice} onRemove={handleRemoveDevice} syncInProgress={status?.syncInProgress ?? false} lastSyncByDevice={status?.lastSyncByDevice} lastSyncEpoch={status?.lastSyncEpoch ?? null} />}
              {countTab === 'proj' && (() => {
                const projects = ((spacesStatus?.spaces ?? []) as any[]).filter(s => s.kind === 'project');
                if (projects.length === 0) return <p className="text-2xs text-fg-muted">Enable sync for a project folder to add it here.</p>;
                // One shared level-2 list, bare rows, like Devices.
                return (
                  <ul className={`${CARD_LEVEL_2} p-1.5 space-y-0.5`}>
                    {projects.map((s: any) => (
                      <li key={s.id} className="flex items-center justify-between gap-2 px-1 py-1">
                        <span className="text-xs text-fg-2 truncate">{s.displayName || s.id.replace('project:', '')}</span>
                        <span className="text-3xs text-fg-muted shrink-0">{s.remote ? 'connected' : 'only on this computer'}</span>
                      </li>
                    ))}
                  </ul>
                );
              })()}
              {countTab === 'conv' && (() => {
                // Most-recent first; show up to 4 with a "+ N more" muted tail.
                const sorted = [...(conversations ?? [])].sort((a, b) => b.lastModified - a.lastModified);
                if (sorted.length === 0) return <p className="text-2xs text-fg-muted">No conversations yet.</p>;
                const shown = sorted.slice(0, 4);
                return (
                  <>
                    <ul className={`${CARD_LEVEL_2} p-1.5 space-y-0.5`}>
                      {shown.map(c => (
                        <li key={c.sessionId} className="flex items-center justify-between gap-2 px-1 py-1">
                          <span className="text-xs text-fg-2 truncate">{c.name}</span>
                          <span className="text-3xs text-fg-muted shrink-0">{relativeMs(c.lastModified)}</span>
                        </li>
                      ))}
                    </ul>
                    {sorted.length > shown.length && (
                      <p className="text-3xs text-fg-muted mt-1.5">+ {sorted.length - shown.length} more, all backed up</p>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        )}
        {/* Conflict / oversize notice / Sync now — enabled & not errored only. */}
        {enabled && !errorMsg && (
          <div className="space-y-2">
            {/* A warning is the tinted box, never coloured body text. */}
            {conflict && (
              <Callout tone="warning">
                Conflicting changes were saved in separate files. Look for “(from …)” in their names.
                {conflictNames.length > 0 && (
                  <div className="mt-1.5 space-y-0.5">
                    {conflictNames.slice(0, 5).map(n => <div key={n} className="text-xs break-words">{n}</div>)}
                    {conflictNames.length > 5 && <div className="text-xs">+ {conflictNames.length - 5} more</div>}
                  </div>
                )}
              </Callout>
            )}
            {notice && <p className="text-xs text-fg-muted">{notice.message}</p>}
            {/* One collapsed line that opens to the reason; the file names are plain lines inside the one box. */}
            {oversizeLine && (
              <Callout tone="warning" collapsible title={oversizeLine.header}>
                {oversizeLine.body}
                <div className="mt-1.5 space-y-0.5">
                  {oversizeNames.map((n, i) => <div key={i} className="text-xs truncate">{n}</div>)}
                </div>
              </Callout>
            )}
            {/* An action under a group is a full-width outlined button. */}
            <Button variant="secondary" onClick={runSpacesSyncNow} className="w-full">Sync now</Button>
          </div>
        )}
      </div>
    </div></div>
  );
}
