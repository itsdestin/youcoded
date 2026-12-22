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

// Module-level cache of the last session.browse() result. WHY: the popup
// re-fetches conversations every time it opens, so the Conversations count
// pill flashed "0" for a beat before the real number arrived. Seeding the
// popup's state from the last-known list shows the previous count instantly
// while the fresh fetch updates it in place. Module scope is the lightest
// fix — Devices/Projects don't flash because their fetches are fast local
// reads, so only this slower browse() call needs a cache.
let conversationsCache: PastSession[] | null = null;

/** The card's state, held by the popup: it starts loading as the popup opens and survives a visit to the wizard. */
export function useMainBackup(failAction: FailAction, clearFailure: () => void) {
  const claude = (window as any).claude;
  // Count-tabs (Devices/Projects/Conversations) — which pill's list shows below the header.
  const [countTab, setCountTab] = useState<'dev' | 'proj' | 'conv'>('dev');
  // Devices in the synced registry — lifted out of the old YourDevices component so
  // the "Devices" count tab and its list share ONE fetch. null = not loaded yet.
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  // Past conversations across all projects — only used for the Conversations count +
  // list. There's no dedicated count IPC, so we reuse session.browse(). Seeded from
  // the module-level cache so reopening the popup shows the last-known count
  // immediately instead of flashing 0. null = never loaded in this app run.
  const [conversations, setConversations] = useState<PastSession[] | null>(conversationsCache);
  // Local "a syncNow() is in flight" flag — drives the blue "Syncing…" header while the
  // box's Sync now / Try again runs (spacesStatus carries no live in-progress signal).
  const [spacesSyncing, setSpacesSyncing] = useState(false);
  // Cross-device sync spaces (spec 2026-07-03) — separate from the backend backups
  // above. Status refetches whenever the engine emits an event so the list and
  // per-space connected/local state stay live.
  const [spacesStatus, setSpacesStatus] = useState<any>(null);
  // Local error from the enable toggle itself (a rejected invoke — e.g. bridge
  // timeout on Android, which has no syncspaces handlers yet). Rendered in the
  // same red note slot as engine error events below.
  const [spacesError, setSpacesError] = useState<string | null>(null);
  // First enable provisions GitHub repos and can take seconds — without a
  // visible pending state the checkbox reads as "didn't take" to a non-developer.
  // false = no toggle in flight; 'on'/'off' = which direction. The direction
  // matters: the header must only show "Setting up…" for an ENABLE in flight —
  // the old boolean showed it during disable too, and (worse) let it mask the
  // real hydrating/error states while enable() awaited the first personal pull.
  const [enabling, setEnabling] = useState<false | 'on' | 'off'>(false);
  // GitHub connection state (device-flow modal). Sync's primary channel needs a
  // GitHub sign-in; we surface a "Connect GitHub…" affordance whenever the
  // structured github:status reports not-authed (NOT by parsing space-manager's
  // error strings — those are a pinned UI contract we display verbatim).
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

  // "Show details" on the sync error box (fix batch 2): a button inside the
  // box now, not a native <details>, so its open state lives here.
  const [showSyncDetails, setShowSyncDetails] = useState(false);
  // Load synced-spaces status now, and re-load on every engine event so the
  // section reflects sync activity (conflicts, connect/disconnect) live.
  // catch {} matches the component's other fetches: a rejected invoke (e.g.
  // 30s bridge timeout on Android, which has no syncspaces handlers yet) must
  // not become an unhandled promise rejection — the section just stays empty.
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

  // Called by the modal after a successful connect: refresh both GitHub and
  // sync status, and if the user was mid-enable (an enable failed on a GitHub
  // problem), re-run enable so sync lights up without a second click.
  const handleGithubConnected = useCallback(async () => {
    await refreshGithubStatus();
    if (wasMidEnableRef.current) {
      wasMidEnableRef.current = false;
      await handleSpacesEnableRef.current?.(true);
      return;
    }
    // Reconnect while sync was already enabled (expired token → red header →
    // "Connect GitHub…"): kick a sync immediately so the header heals now,
    // not at the next 120s poll. Method-guarded like every syncSpaces call;
    // enabledRef (not spacesStatus) avoids a stale closure here.
    if (spacesEnabledRef.current) {
      setSpacesError(null);
      try { await (window as any).claude?.syncSpaces?.syncNow?.(); } catch { /* error events surface it */ }
    }
  }, [refreshGithubStatus]);

  // Enable/disable toggle. try/catch: on rejection, surface the message in the
  // red note slot and re-fetch status so the checkbox reflects reality instead
  // of silently staying out of sync with the engine.
  const handleSpacesEnable = useCallback(async (enabled: boolean) => {
    // Preflight (2026-07-22): if GitHub isn't ready, route the user straight
    // into the connect flow instead of letting enable() fail into an error
    // state they then have to recover from. wasMidEnableRef makes the completed
    // connect resume the enable automatically. Fetched FRESH here — not from
    // githubStatus state — because the post-connect resume re-enters this
    // callback through a ref whose closure still holds the pre-connect status,
    // and a stale "unauthed" would reopen the modal in a loop. A missing
    // handler (older shim / Android) resolves null and skips the preflight
    // rather than blocking the toggle on an unknown.
    if (enabled) {
      const statusFn = (window as any).claude?.github?.status;
      const gs = typeof statusFn === 'function' ? await statusFn().catch(() => null) : null;
      if (gs) setGithubStatus(gs);
      // Gate on authed ONLY (Phase 2): a stored app token with no gh CLI is a
      // fully working state (REST provisioning + in-transport credentials), so
      // requiring `installed` here would bounce already-connected users into
      // the modal. gh-missing is handled INSIDE the modal (Install CLI button)
      // for users who do need to connect.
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
      // enable() deliberately does NOT reject on provisioning failures (they
      // ride error events) — so a resolved enable is not proof of success.
      // If any active space came back without a remote, provisioning failed;
      // arm the same connect-then-resume recovery the rejection path uses,
      // and refresh github:status so the error CTA is accurate.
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

  // Device registry fetch (lifted from YourDevices). Method-exists guard so remote /
  // older Android without the handler degrades to an empty list instead of throwing.
  // Returns the list it fetched as well as storing it: handleRemoveDevice has to
  // inspect the FRESH list synchronously (React state won't have updated yet).
  const loadDevices = useCallback(async (): Promise<DeviceRow[]> => {
    const fn = (window as any).claude?.syncSpaces?.listDevices;
    if (typeof fn !== 'function') { setDevices([]); return []; }
    try {
      const list = await fn();
      // Fix: the method EXISTING doesn't mean it answered with a list. Android's
      // stub replies { ok:false, error:'not-implemented-on-mobile' } and the remote
      // shim always RESOLVES (it never rejects on ok:false), so a non-array lands
      // here and .map()/.some() would throw and take the whole Devices tab down.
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
      // The handler answers { ok:false } for a failed rename; the old name simply came back with no word (card #134).
      if (res && res.ok === false) failAction("Couldn't rename this device", res.error ? { message: res.error } : '', () => { void handleRenameDevice(id, name); });
      else clearFailure();
    } catch (e) { failAction("Couldn't rename this device", e, () => { void handleRenameDevice(id, name); }); }
    await loadDevices(); // re-fetch so the fold-on-read authoritative name is shown
  }, [loadDevices, failAction, clearFailure]);
  // Returns a plain-words failure note, or null on success — DevicesTab renders it.
  // Discarding the result would be wrong: both handlers answer { ok:false } for a
  // real failure and { ok:false, error } for the self-guard, so silence would leave
  // the user staring at a row that didn't go away with no idea why.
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
    // ok:true is not proof the row is gone: a peer's sync can bring a conflict
    // copy back right after the delete (a locked file now fails as ok:false).
    // Trust the refetch over the answer — but say nothing about a cause we can't see.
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
        // On failure keep the last-known list (a slightly stale count beats
        // flashing back to 0); [] only when nothing was ever loaded.
        setConversations(conversationsCache ?? []);
      }
    })();
  }, [claude]);

  // Wrap syncNow() so the header shows the blue "Syncing…" state while it runs. .catch
  // routes a rejected invoke into the same red note slot as before; .finally clears the
  // flag whether it resolved or failed. Used by the box's "Sync now" and "Try again".
  const runSpacesSyncNow = useCallback(() => {
    setSpacesSyncing(true);
    // Clear the PREVIOUS attempt's error before retrying. Without this, the
    // "Try again" button could never turn the header green again: a failure set
    // spacesError and nothing ever cleared it, so a succeeding retry still read
    // as "Couldn't sync". A retry that fails again re-sets it in the catch.
    setSpacesError(null);
    void (window as any).claude.syncSpaces.syncNow()
      .catch((err: any) => setSpacesError(plainMessage(err)))
      .finally(() => setSpacesSyncing(false));
  }, []);

  // Recent sync events for DISPLAY only. `hub-status` entries drive the
  // "Instant sync" status line below (that's their surface); `projects-changed`
  // is a pure list-refresh signal (2026-07-13) with no user-facing notice.
  // Filtering both out keeps the conflict/error notices clean. The raw events
  // stay in spacesStatus.recentEvents — only the display is filtered.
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
  // An error only counts while it's UNRESOLVED — i.e. no later
  // 'synced' for that same space. The old scan took the newest error
  // in the never-cleared last-50 buffer, so a single transient
  // watcher hiccup kept this header red for ~100 minutes while syncs
  // succeeded behind it. Ordering + per-space scoping live in the
  // pure helper the project dots already use (sync-dot-state.ts).
  const engineError = latestUnresolvedError(spacesStatus as unknown as SyncStatusData | null);
  const errorMsg = spacesError ?? engineError?.message;
  const enabled = !!spacesStatus?.enabled;
  const githubUnauthed = !!(githubStatus && !githubStatus.authed);
  // Coded auth failure (expired/revoked token, never-connected
  // device). githubUnauthed alone misses the stored-but-expired
  // token case: github:status still reads authed because a token
  // EXISTS — only the engine's 401/auth-refused error knows it
  // stopped working. Matches the machine code, never the prose.
  const authError = engineError?.errorCode === 'github-auth';
  const login = githubStatus?.login;

  // Resolve the single header state via the pure, pinned ladder
  // (sync-dot-state.ts). Green is evidence-gated there: every
  // active space provisioned AND the Personal space has completed
  // a first real sync — a never-synced device reads as
  // setup/hydrating, never "All synced" (the beta.8 VM bug).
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

  // The raw space-manager error string is developer-grade git stderr
  // (e.g. "fatal: Unable to create '…/index.lock': File exists"). Per
  // docs/error-message-standards.md we surface a plain-language SUMMARY
  // as the sub-text and keep the raw text behind a "Show details"
  // disclosure below — never a wall of jargon as the primary message.
  const errorSummary = errorMsg ? summarizeSpaceSyncError(errorMsg as string, engineError?.errorCode) : null;
  const sub =
    hk === 'setup' ? 'Creating your private repositories — a few seconds.' :
    hk === 'off' ? 'Turn on to back up and sync across your devices' :
    hk === 'waiting-github' ? 'Connect your account to start syncing' :
    // WHY the account line, not the error (fix batch 2, 2026-09-26 —
    // decisions.md P-2): the header stays an ordinary setting row;
    // the problem itself moves into the danger box below, in normal
    // grey text. It used to be this sub-line, painted red.
    hk === 'error' ? syncingSub :
    // First sync: repos exist but this device hasn't finished its
    // first pull. Named honestly — "Setting up… a few seconds" over
    // a multi-minute download read as a stall (2026-07-20 report).
    hk === 'hydrating' ? 'This can take a few minutes on first sync.' :
    hk === 'syncing' ? syncingSub :
    syncedSub;

  // Not-enabled + error + GitHub-authed collapses to the plain 'off'
  // header (only error + UNauthed gets 'waiting-github'), which used to
  // hide the failure entirely — e.g. an enable attempt that failed for a
  // non-GitHub reason looked like nothing happened. Surface the error in
  // the same danger box the enabled+error state uses — the same
  // plain-language summary, raw text behind "Show details".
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

  // WHY inside the box, at the right (fix batch 2, 2026-09-26 —
  // decisions.md "Errors and warnings in a setting", settings-
  // pieces#P-2): Show details, Connect GitHub and Try again are the
  // problem's own actions, so they sit in the problem's box. Order is
  // outlined first, the one filled main action (Try again) last, so it
  // lands at the far right like every button pair in the app.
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
      {/* Offered only when the failure IS a GitHub sign-in problem (the
          coded 'github-auth' error). "GitHub reads signed out" alone was
          not proof — sync can run on the system's own gh login — so the
          button appeared beside unrelated failures (Destin, 2026-09-16). */}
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

  // Card-levels trial: the old "well card" is now LEVEL-1 like every
  // other top-level box here; `p-3 space-y-2.5` replaces `border-t` dividers.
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
          {/* Enable toggle — migrated to the shared Toggle (spec changes
              15/16). The geometry is unchanged (this row's 36x20 IS the
              primitive's), but the on-state moves off hardcoded green-600
              onto the theme accent, and the disabled dimming now comes from
              the primitive instead of the local opacity-50/cursor-wait pair.
              onChange gets the NEXT value, so we pass it straight through
              — same flip direction the old !enabled click had, because
              `checked` is toggleOn (pending direction, else enabled). */}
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
        {/* WHY a danger Callout SUB-BOX here (fix batch 2, 2026-09-26 —
            decisions.md P-2): the problem is the same tinted box as every
            warning in the app (the "too big to sync" box below is the
            reference), sitting inside the sync setting's own container,
            text in normal grey, its buttons inside it at the right.
            Before: a red sub-line under the title, a bare "▸ Show
            details" on the left and Try again floating on the right —
            Destin: "sync errors and show details dropdown are not
            styled properly" (fix batch 1, B1-6).
            The raw git text stays behind Show details
            (error-message-standards.md); it opens under the sentence, so
            the buttons never move. */}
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
              // WHY flex-wrap + tighter phone gap (Destin, 2026-11-01: "conversations pill inaccessible"): on a phone the
              // third pill ran off the card's edge where it could not be tapped; now it drops to a second line if needed.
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
            {/* WHY a warning Callout, not amber text (fix batch 2 — design
                guide "Status and notices": never coloured body text; every
                warning is the one tinted box). Same words. */}
            {conflict && (
              <Callout tone="warning">
                Conflicting changes were saved in separate files. Look for “(from …)” in their names.
              </Callout>
            )}
            {notice && <p className="text-xs text-fg-muted">{notice.message}</p>}
            {/* The app's warning card, collapsed to one informative line
                (review, 2026-09-16); it opens to the reason and the names.
                WHY bare names, not each its own box (round 4 — Destin:
                "bare names like they were before, inside ONE shared
                container, not 3 separate boxes"): the Callout itself is
                that one shared container — a name is a plain line in it. */}
            {oversizeLine && (
              <Callout tone="warning" collapsible title={oversizeLine.header}>
                {oversizeLine.body}
                <div className="mt-1.5 space-y-0.5">
                  {oversizeNames.map((n, i) => <div key={i} className="text-xs truncate">{n}</div>)}
                </div>
              </Callout>
            )}
            {/* .catch (inside runSpacesSyncNow) routes a failed invoke into the error box.
                WHY a full-width outlined Button (fix batch 2 — decisions.md
                "Follow-up actions", settings-pieces#P-3): an action under a
                group is never underlined text. */}
            <Button variant="secondary" onClick={runSpacesSyncNow} className="w-full">Sync now</Button>
          </div>
        )}
      </div>
    </div></div>
  );
}
