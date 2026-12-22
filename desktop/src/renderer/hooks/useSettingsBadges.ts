import { isSyncAlarm } from '../state/sync-display-state';
import { useState, useEffect, useMemo } from 'react';
import type { SyncWarning } from '../../main/sync-state';
import { latestUnresolvedError, type SyncStatusData } from '../components/sync-dot-state';
import { useExpiredSignIns } from './useExpiredSignIns';

export function useSettingsBadges(syncWarnings: SyncWarning[] | null) {
  const [settingsBadge, setSettingsBadge] = useState(false);

  // Blue: no remote client connected.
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

  // Red also covers sync-spaces failures.
  const [spacesFailing, setSpacesFailing] = useState(false);
  useEffect(() => {
    const api = window.claude?.syncSpaces;
    if (typeof api?.status !== 'function') return;
    let cancelled = false;
    // Newest request wins.
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      api.status()
        .then((s: SyncStatusData | null) => { if (!cancelled && mine === seq) setSpacesFailing(!!s?.enabled && !!latestUnresolvedError(s)); })
        .catch(() => {}); // benign: no sync-spaces host (e.g. the phone), so no dot
    };
    load();
    // Any event: turning sync off arrives as 'projects-changed'.
    const off = api.onEvent?.(() => load());
    return () => { cancelled = true; if (typeof off === 'function') off(); };
  }, []);

  // Red dot for a failure in either sync system, or an expired sign-in.
  const signInExpired = useExpiredSignIns();
  const settingsDangerBadge = useMemo(
    () => spacesFailing || signInExpired || (syncWarnings ?? []).some(isSyncAlarm),  // never-set-up is grey, no dot
    [spacesFailing, signInExpired, syncWarnings],
  );

  return { settingsBadge, settingsDangerBadge };
}
