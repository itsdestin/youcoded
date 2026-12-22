// The two dots on the settings gear: a blue one while no other device is connected, a red one when sync or a sign-in
// is failing.
import { isSyncAlarm } from '../state/sync-display-state';
import { useState, useEffect, useMemo } from 'react';
import type { SyncWarning } from '../../main/sync-state';
import { latestUnresolvedError, type SyncStatusData } from '../components/sync-dot-state';
import { useExpiredSignIns } from './useExpiredSignIns';

export function useSettingsBadges(syncWarnings: SyncWarning[] | null) {
  const [settingsBadge, setSettingsBadge] = useState(false);

  // The gear's "Set up remote access" badge: shown while no remote client is connected. One read, then status pushes.
  useEffect(() => {
    const claude = window.claude;
    if (!claude?.remote) return;
    claude.remote.getClientCount().then((count: number) => {
      setSettingsBadge(count === 0);
    }).catch(() => {}); // benign: with no count there is no blue dot, and the next status push sets it
    const off = claude.remote.onStatus?.((status: { clientCount?: number } | null) => {
      if (typeof status?.clientCount === 'number') setSettingsBadge(status.clientCount === 0);
    });
    return () => { off?.(); };
  }, []);

  // The gear also reads sync-spaces failures, the same way the Sync panel does.
  const [spacesFailing, setSpacesFailing] = useState(false);
  useEffect(() => {
    const api = window.claude?.syncSpaces;
    if (typeof api?.status !== 'function') return;
    let cancelled = false;
    // Only the newest request may set the dot — answers can arrive out of order.
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      api.status()
        .then((s: SyncStatusData | null) => { if (!cancelled && mine === seq) setSpacesFailing(!!s?.enabled && !!latestUnresolvedError(s)); })
        .catch(() => {}); // benign: no sync-spaces host (e.g. the phone), so no dot
    };
    load();
    // Any event: turning sync off arrives as 'projects-changed', not error/synced.
    const off = api.onEvent?.(() => load());
    return () => { cancelled = true; if (typeof off === 'function') off(); };
  }, []);

  // Red dot on the gear icon so the user can't miss a sync failure — from
  // either sync system.
  const signInExpired = useExpiredSignIns(); // card #236: an expired sign-in lights it too (round 2 Q-dot)
  const settingsDangerBadge = useMemo(
    () => spacesFailing || signInExpired || (syncWarnings ?? []).some(isSyncAlarm), // never-set-up is grey, no dot
    [spacesFailing, signInExpired, syncWarnings],
  );

  return { settingsBadge, settingsDangerBadge };
}
