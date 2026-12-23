// The "Get beta builds" switch and automatic updates. Desktop only (Android has no channel). An
// install never asked inherits its build's answer (main decides `effective`), else beta testers
// would stop getting betas. Its own file: shown in Settings and in the update popup.
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Toggle } from './settings-toggle';
import { CARD_LEVEL_1, SectionLabel, SettingRow } from './ui';

/** Shared so both surfaces report the same thing. */
function useBetaChannel(): [boolean | null, () => void] {
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Android, remote and older hosts lack the method (throws synchronously); .catch covers refusal.
    const api = window.claude?.update as
      | { getBetaChannel?: () => Promise<{ effective: boolean; unsupported?: true }> }
      | undefined;
    if (typeof api?.getBetaChannel !== 'function') return;
    api.getBetaChannel()
      // Only a real boolean shows the row: unsupported or older replies have none.
      .then((s) => { if (!cancelled && !s?.unsupported && typeof s?.effective === 'boolean') setEnabled(s.effective); })
      // Refused: better no switch than a false "off".
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const flip = () => {
    if (enabled === null) return;
    const next = !enabled;
    setEnabled(next);  // optimistic
    window.claude.update.setBetaChannel(next)
      .then((s) => setEnabled(s.effective))
      .catch(() => setEnabled(!next));  // revert on failure
  };

  return [enabled, flip];
}

// Short for the truncating 'nav' row; full in the update popup.
const DESCRIPTION =
  'Offers pre-release versions as updates. Full releases always win over a beta of the same version.';
const DESCRIPTION_SHORT = 'Offers pre-release versions as updates';

/**
 * The row. `card` puts it under an "Updates" label (update popup); `icon` is for Help & feedback.
 * Stays a SettingRow (ast-grep `no-hand-rolled-setting-row-toggle`).
 */
export function BetaChannelRow(
  { card, icon, variant = 'item' }:
    { card?: boolean; icon?: React.ReactNode; variant?: 'nav' | 'item' } = {},
) {
  const [enabled, flip] = useBetaChannel();
  // Nothing until known (no OFF→ON flicker), and nothing without a channel.
  if (enabled === null) return null;
  const row = (
    <SettingRow
      // 'nav' matches its neighbours' 32px icon column.
      variant={variant}
      header={card}
      icon={icon}
      title="Get beta builds"
      description={variant === 'nav' ? DESCRIPTION_SHORT : DESCRIPTION}
      control={<Toggle enabled={enabled} onToggle={flip} label="Get beta builds" />}
    />
  );
  // In the popup: a label and one card with the setting rows.
  if (!card) return row;
  return (
    <section>
      <SectionLabel className="mb-2">Updates</SectionLabel>
      {/* Both update settings share one card. */}
      <div className={`${CARD_LEVEL_1} px-3 py-1`}>{row}<AutoInstallRow header /></div>
    </section>
  );
}

/** "Install updates automatically" as one store: the popup subtitle and the switch must agree. */
let autoInstall: boolean | null = null;
let autoInstallLoading = false;
// Once a definite answer arrives (even unsupported), don't re-ask.
let autoInstallResolved = false;
// An older reply must not move the switch back after a newer flip.
let autoInstallRequest = 0;
type AutoInstallReply = { supported?: unknown; enabled?: unknown } | null | undefined;
/** boolean; null for supported:false; undefined for a malformed reply. */
function readAutoInstallReply(s: AutoInstallReply): boolean | null | undefined {
  if (!s || typeof s.supported !== 'boolean') return undefined;
  if (!s.supported) return null;
  return typeof s.enabled === 'boolean' ? s.enabled : undefined;
}
const autoInstallListeners = new Set<() => void>();
function setAutoInstallValue(v: boolean | null) {
  autoInstall = v;
  for (const l of autoInstallListeners) l();
}
function subscribeAutoInstall(l: () => void) {
  autoInstallListeners.add(l);
  // Android and remote have no installer, so no method.
  const api = window.claude?.update as
    | { getAutoInstall?: () => Promise<AutoInstallReply> }
    | undefined;
  if (!autoInstallResolved && !autoInstallLoading && typeof api?.getAutoInstall === 'function') {
    autoInstallLoading = true;
    const startedAt = autoInstallRequest;
    api.getAutoInstall()
      .then((s) => {
        const v = readAutoInstallReply(s);
        // Malformed: hide, allow a later retry.
        if (v === undefined) return;
        autoInstallResolved = true;
        // A flip made meanwhile wins.
        if (startedAt === autoInstallRequest) setAutoInstallValue(v);
      })
      .catch(() => {})
      .finally(() => { autoInstallLoading = false; });
  }
  return () => { autoInstallListeners.delete(l); };
}

/** Test seam. */
export function resetAutoInstallStoreForTests() {
  autoInstall = null; autoInstallLoading = false; autoInstallResolved = false; autoInstallRequest = 0;
  autoInstallListeners.clear();
}

/** null until known, or without automatic updates (Android, remote). */
export function useAutoInstall(): [boolean | null, () => void] {
  const enabled = useSyncExternalStore(subscribeAutoInstall, () => autoInstall);
  const flip = () => {
    if (enabled === null) return;
    const previous = enabled;
    const next = !enabled;
    const mine = ++autoInstallRequest;
    setAutoInstallValue(next);  // optimistic
    const api = window.claude.update as unknown as { setAutoInstall: (on: boolean) => Promise<AutoInstallReply> };
    // A reply without boolean `supported` is an error: revert, don't hide the row.
    const revert = () => { if (mine === autoInstallRequest) setAutoInstallValue(previous); };
    api.setAutoInstall(next)
      .then((s) => {
      if (mine !== autoInstallRequest) return; // a newer flip owns the switch
        const v = readAutoInstallReply(s);
        if (v === undefined) revert(); else setAutoInstallValue(v);
      })
      .catch(revert);
  };
  return [enabled, flip];
}

// Short for 'nav'. No "when you quit": password computers don't install on quit.
const AUTO_DESCRIPTION =
  'Downloads new versions by itself. Off: you choose when to update.';
const AUTO_DESCRIPTION_SHORT = 'Downloads new versions by itself';

/** Shown beside Get beta builds in both places. */
export function AutoInstallRow(
  { icon, variant = 'item', header }: { icon?: React.ReactNode; variant?: 'nav' | 'item'; header?: boolean } = {},
) {
  const [enabled, flip] = useAutoInstall();
  if (enabled === null) return null;
  return (
    <SettingRow
      variant={variant}
      // Unboxed like the beta row: a box inside the card reads as a third level.
      header={header}
      icon={icon}
      title="Install updates automatically"
      description={variant === 'nav' ? AUTO_DESCRIPTION_SHORT : AUTO_DESCRIPTION}
      control={<Toggle enabled={enabled} onToggle={flip} label="Install updates automatically" />}
    />
  );
}
