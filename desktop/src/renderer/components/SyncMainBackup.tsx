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
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, SectionLabel, Toggle } from './ui';

// Last session.browse() result, kept across popup openings so the Conversations count does not flash 0 while it is
// fetched again.
let conversationsCache: PastSession[] | null = null;

/** The card's state, held by the popup: it starts loading as the popup opens and survives a visit to the wizard. */
export function useMainBackup(failAction: FailAction, clearFailure: () => void) {
  const claude = (window as any).claude;
  // Count-tabs (Devices/Projects/Conversations) — which pill's list shows below the header.
  const [countTab, setCountTab] = useState<'dev' | 'proj' | 'conv'>('dev');
  // Devices in the synced registry — lifted out of the old YourDevices component so
  // the "Devices" count tab and its list share ONE fetch. null = not loaded yet.
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  // For the Conversations count and list (there is no count call). Seeded from the module cache; null means never
  // loaded.
  const [conversations, setConversations] = useState<PastSession[] | null>(conversationsCache);
  // Local "a syncNow() is in flight" flag — drives the blue "Syncing…" header while the
  // box's Sync now / Try again runs (spacesStatus carries no live in-progress signal).
  const [spacesSyncing, setSpacesSyncing] = useState(false);
  // Cross-device sync spaces, separate from the backups. Refetched on every engine event.
  const [spacesStatus, setSpacesStatus] = useState<any>(null);
  // Local error from the enable toggle itself (a rejected invoke — e.g. bridge
  // timeout on Android, which has no syncspaces handlers yet). Rendered in the
  // same red note slot as engine error events below.
  const [spacesError, setSpacesError] = useState<string | null>(null);
  // The first enable creates GitHub repos and takes seconds. The direction is kept so "Setting up…" shows only for an
  // enable.
  const [enabling, setEnabling] = useState<false | 'on' | 'off'>(false);
  // GitHub sign-in state. "Connect GitHub…" follows github:status, never a parse of the engine's error strings.
  const [githubStatus, setGithubStatus] = useState<{ installed: boolean; authed: boolean; login?: string } | null>(null);
  const [showConnectGithub, setShowConnectGithub] = useState(false);
  // When an enable attempt fails on a GitHub problem, remember it so a
  // successful connect can re-kick enable automatically ("everything appears"
  // without a second click).
  const wasMidEnableRef = useRef(false);
  // Latest handleSpacesEnable, so handleGithubConnected can re-invoke it without
  // a declaration-order / stale-closure problem (the callback is defined below).
  const handleSpacesEnableRef = useRef<((enabled: boolean) => Promise<void>) | null>(null);
  // Live "sync is enabled" fact for handleGithubConnected's reconnect-heal —
  // a ref (not spacesStatus in the closure) for the same stale-closure reason
  // as handleSpacesEnableRef above.
  const spacesEnabledRef = useRef(false);
  useEffect(() => { spacesEnabledRef.current = !!spacesStatus?.enabled; }, [spacesStatus]);

  const [showSyncDetails, setShowSyncDetails] = useState(false);
  // Load sync-spaces status now and on every engine event. A rejected call just leaves the section empty.
  const refreshSpacesStatus = useCallback(async () => {
    try { setSpacesStatus(await (window as any).claude.syncSpaces.status()); } catch {}
  }, []);
  useEffect(() => {
    void refreshSpacesStatus();
    const off = (window as any).claude.syncSpaces.onEvent?.(() => { void refreshSpacesStatus(); });
    return () => { off?.(); };
  }, [refreshSpacesStatus]);

  // GitHub connection status. Method-exists guard so an older shim / Android
  // (no handler) degrades to null (unknown → no affordance) instead of throwing.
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

  // Enable/disable toggle. try/catch: on rejection, surface the message in the
  // red note slot and re-fetch status so the checkbox reflects reality instead
  // of silently staying out of sync with the engine.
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
      // Remember an enable-turn-on that failed so a subsequent GitHub connect
      // can re-kick it automatically. (Enable also emits a provisioning error
      // event when gh is missing / not signed in — same recovery target.)
      if (enabled) wasMidEnableRef.current = true;
      await refreshSpacesStatus();
      // A failed enable is very often a GitHub problem — refresh github:status
      // so the "Connect GitHub…" affordance next to the error note is accurate.
      await refreshGithubStatus();
    }
    setEnabling(false);
  }, [claude, refreshSpacesStatus, refreshGithubStatus]);
  useEffect(() => { handleSpacesEnableRef.current = handleSpacesEnable; }, [handleSpacesEnable]);

  // A screen without the handler gets an empty list. Returns the list too: handleRemoveDevice checks the fresh one.
  const loadDevices = useCallback(async (): Promise<DeviceRow[]> => {
    const fn = (window as any).claude?.syncSpaces?.listDevices;
    if (typeof fn !== 'function') { setDevices([]); return []; }
    try {
      const list = await fn();
      // A handler can exist and still answer { ok:false } rather than a list, which would crash .map().
      const rows = Array.isArray(list) ? list : [];
      setDevices(rows);
      return rows;
    } catch { setDevices([]); return []; }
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
    // Surface the handler's OWN reason when it gave one (the self-guard does);
    // otherwise stay non-committal — we genuinely don't know why it failed, and
    // guessing a cause here would be a misleading error.
    if (!res?.ok) return res?.error || 'Could not remove this device.';
    // ok:true is not proof: a peer's sync can bring the row back. Trust the refetched list, and claim no cause.
    if (after.some(d => d.id === id)) return 'This device is still listed. The remove did not take.';
    return null;
  }, [loadDevices]);
  // Load devices on mount and whenever sync flips on — the first enable provisions the
  // Personal space that backs the registry, so the list can go empty -> populated.
  useEffect(() => { void loadDevices(); }, [loadDevices, spacesStatus?.enabled]);

  // Conversations for the count tab. session.browse() can be a touch slow, so this is
  // fire-and-forget and non-blocking; [] on failure keeps the count at zero.
  useEffect(() => {
    (async () => {
      try {
        const list = await claude.session?.browse?.();
        const fresh = Array.isArray(list) ? list : [];
        // Keep the module cache current so the NEXT popup open starts from this value.
        conversationsCache = fresh;
        setConversations(fresh);
      } catch {
        // Keep the last-known list on failure; [] only if nothing was ever loaded.
        setConversations(conversationsCache ?? []);
      }
    })();
  }, [claude]);

  // Wrap syncNow() so the header shows the blue "Syncing…" state while it runs. .catch
  // routes a rejected invoke into the same red note slot as before; .finally clears the
  // flag whether it resolved or failed. Used by the box's "Sync now" and "Try again".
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
    spacesStatus, spacesError, githubStatus, enabling, spacesSyncing, showConnectGithub, setShowConnectGithub,
    showSyncDetails, setShowSyncDetails, countTab, setCountTab, devices, conversations, visibleSpaceEvents,
    handleGithubConnected, handleSpacesEnable, handleRenameDevice, handleRemoveDevice, runSpacesSyncNow,
  };
}

export function SyncMainBackup({ main, status }: { main: ReturnType<typeof useMainBackup>; status: SyncStatus | null }) {
  const {
    spacesStatus, spacesError, githubStatus, enabling, spacesSyncing, setShowConnectGithub, showSyncDetails,
    setShowSyncDetails, countTab, setCountTab, devices, conversations, visibleSpaceEvents,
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

  const dot =
    hk === 'setup' ? 'bg-blue-400 animate-pulse' :
    hk === 'off' ? 'bg-fg-muted/40' :
    hk === 'waiting-github' ? 'bg-amber-700' :
    hk === 'error' ? 'bg-red-500' :
    hk === 'hydrating' ? 'bg-blue-400 animate-pulse' :
    hk === 'syncing' ? 'bg-blue-400 animate-pulse' :
    'bg-green-400';

  const title =
    hk === 'setup' ? 'Setting up…' :
    hk === 'off' ? 'Backup & sync is off' :
    hk === 'waiting-github' ? 'Waiting on GitHub' :
    hk === 'error' ? "Couldn't sync" :
    hk === 'hydrating' ? 'Downloading your synced data…' :
    hk === 'syncing' ? 'Syncing…' :
    'All synced';

  // Instant-sync phrase (reuses the syncHub logic) + relative last-sync.
  // lastSyncEpoch is the app-wide sync marker (seconds) — the only relative
  // time we have — so it's shown only when present ("if available").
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

  // Toggle reflects the pending direction when a toggle is in flight
  // (so a disable click flips it off immediately instead of holding
  // "on" until the round-trip settles), else the real enabled state.
  const toggleOn = enabling ? enabling === 'on' : enabled;

  // Count tabs only when enabled & healthy (not off/setup/error/waiting).
  const showTabs = hk === 'synced' || hk === 'syncing';
  const devCount = devices?.length ?? 0;
  const projCount = ((spacesStatus?.spaces ?? []) as any[]).filter(s => s.kind === 'project').length;
  const convCount = conversations?.length ?? 0;
  const tabDefs = [
    { key: 'dev' as const, count: devCount, word: devCount === 1 ? 'Device' : 'Devices' },
    { key: 'proj' as const, count: projCount, word: projCount === 1 ? 'Project' : 'Projects' },
    { key: 'conv' as const, count: convCount, word: convCount === 1 ? 'Conversation' : 'Conversations' },
  ];

  // CTA row — tucked directly under the sub (aligned past the dot, no
  // divider). Only the not-yet-connected state has one now: the error
  // state's buttons live INSIDE its danger box (errorActions below).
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
      {/* Try again reuses syncNow() with the existing .catch error routing. */}
      {hk === 'error' && (
        <Button size="sm" onClick={runSpacesSyncNow}>
          Try again
        </Button>
      )}
    </>
  ) : null;

  const conflict = enabled && visibleSpaceEvents.some((e: any) => e.type === 'conflict');
  const notice = enabled ? [...visibleSpaceEvents].reverse().find((e: any) => e.type === 'notice') : null;
  // Files too big to sync. Named by conversation title where the file is
  // a transcript (<id>.jsonl) the conversation list knows; else by path.
  const oversizeLine = enabled ? oversizeNotice(spacesStatus as unknown as SyncStatusData | null) : null;
  const oversizeNames = ((spacesStatus?.oversize ?? []) as Array<{ files: string[] }>)
    .flatMap(o => o.files)
    .map(f => {
      const id = f.replace(/\\/g, '/').split('/').pop()?.replace(/\.jsonl?$/, '');
      return conversations?.find(c => c.sessionId === id)?.name ?? f;
    });

  // A level-1 card like the other top-level boxes.
  return (<div>
    <SectionLabel className="mb-2">Main backup</SectionLabel>{/* WHY: a label, never a card, first under the title (nothing-bare NB-3) */}
    <div className={`${CARD_LEVEL_1} overflow-hidden`}>
      <div className="p-3 space-y-2.5">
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
            disabled={!!enabling}
            className="mt-0.5"
            title={enabled ? 'Cross-device sync on — click to turn off' : 'Cross-device sync off — click to turn on'}
          />
        </div>
        {/* Action tucked under the reason — same box, no divider. */}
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
        {/* Count tabs + list (enabled & healthy only). No `border-t` —
            the wrapper's own `space-y-2.5` separates sections. */}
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
                    <span className="font-bold text-xs">{t.count}</span> {t.word}
                  </button>
                );
              })}
            </div>
            <div role="tabpanel">
              {countTab === 'dev' && <DevicesTab devices={devices} onRename={handleRenameDevice} onRemove={handleRemoveDevice} syncInProgress={status?.syncInProgress ?? false} lastSyncByDevice={status?.lastSyncByDevice} lastSyncEpoch={status?.lastSyncEpoch ?? null} />}
              {countTab === 'proj' && (() => {
                const projects = ((spacesStatus?.spaces ?? []) as any[]).filter(s => s.kind === 'project');
                if (projects.length === 0) return <p className="text-2xs text-fg-muted">Turn on sync for a project folder to add it here.</p>;
                // One shared level-2 list, bare rows — matches Devices above.
                return (
                  <ul className={`${CARD_LEVEL_2} p-1.5 space-y-0.5`}>
                    {projects.map((s: any) => (
                      <li key={s.id} className="flex items-center justify-between gap-2 px-1 py-1">
                        <span className="text-xs text-fg-2 truncate">{s.displayName || s.id.replace('project:', '')}</span>
                        <span className="text-3xs text-fg-muted shrink-0">{s.remote ? 'connected' : 'local only'}</span>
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
