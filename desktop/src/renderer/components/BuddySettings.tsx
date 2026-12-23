// Settings → Buddy floater: the row and its popup.
import { useState, useEffect, useCallback, useRef } from 'react';
import { useCurrentPlatform } from '../platform';
import { useScreenOpen } from '../shoot-mode';
// The Linux/KDE helper's state, typed centrally so this popup and App.tsx agree on `needed`.
import type { BuddyHelperStatus, BuddyStyle } from '../../shared/types';
import { BuddyStyleRow, readBuddyStyle, saveBuddyStyle, trayPlaceName } from './BuddyStyleRow';
import { Toggle } from './settings-toggle';
import { Button, Dialog, SettingRow, Callout } from './ui';

// Row and popup for the buddy. Off by default; App.tsx reads
// localStorage['youcoded-buddy-enabled'] on launch.
function BuddyIcon() {
  // Simplified mascot outline: the full mascot is too detailed at 16px.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="4" width="14" height="12" rx="4" />
      <circle cx="9.3" cy="10" r="0.6" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="10" r="0.6" fill="currentColor" stroke="none" />
      <path d="M2 9v3M22 9v3" />
      <path d="M9 20h2M13 20h2" />
    </svg>
  );
}

// Remote screens' buddy methods throw (`?.` only checks existence); window.claude.window exists
// only in Electron, and getPlatform() can't tell.
const isDesktopShell = () => !!(window as any).claude?.window;

// tests/buddy-helper-states.test.tsx drives the helper's three states through this component.
export default function BuddyButton() {
  const [enabled, setEnabled] = useState<boolean>(() =>
    localStorage.getItem('youcoded-buddy-enabled') === '1',
  );
  // The preference is the source of truth; others write it too.
  const syncEnabledToPreference = useCallback(() => {
    setEnabled(localStorage.getItem('youcoded-buddy-enabled') === '1');
  }, []);
  // Floating mascot or tray icon. The ref lets applyEnabled send the latest.
  const [style, setStyle] = useState<BuddyStyle>(readBuddyStyle);
  const styleRef = useRef(style);
  // The bar's hide button dismisses for this run; main broadcasts it.
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/buddy', () => setOpen(true)); // photo-only build
  // The real OS, not the app shell: must not fire on Windows/macOS.
  const platform = useCurrentPlatform();

  // needed: the app can't move its windows. Gate on `needed`, never `supported` alone (false on
  // X11, where the buddy works).
  const [helper, setHelper] = useState<BuddyHelperStatus | null>(null);
  const [consent, setConsent] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  // Own flags: removal must not share install's spinner or error.
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Main's refusal reason; cleared on next attempt.
  const [showError, setShowError] = useState<string | null>(null);

  // Re-asked on each open: `supported` can be wrong once (DBus timeout at boot).
  useEffect(() => {
    if (!isDesktopShell() || platform !== 'linux' || !open) return;
    let alive = true;
    window.claude.buddy?.helperStatus?.()
      .then((h: BuddyHelperStatus) => {
        if (!alive) return;
        setHelper(h);
        // The helper was switched off under a buddy that was on: show off now, as the next launch would.
        // Switching on again asks to add it.
        if (h.needed && h.supported && !h.installed && !h.unanswered) {
          setEnabled(false);
          localStorage.setItem('youcoded-buddy-enabled', '0');
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [platform, open]);

  useEffect(() => {
    if (!isDesktopShell()) return;
    let alive = true;
    window.claude.buddy?.getStatus?.()
      .then((s: { dismissed: boolean; visible?: boolean }) => {
        if (!alive) return;
        setDismissed(!!s?.dismissed);
        syncEnabledToPreference();
      })
      .catch(() => {});
    const off = window.claude.buddy?.onStatusChanged?.(
      (s: { dismissed: boolean; visible?: boolean; style?: BuddyStyle }) => {
        setDismissed(!!s?.dismissed);
        // The tray menu can switch back to floating; save it. Only while visible.
        if (s?.visible && (s.style === 'floating' || s.style === 'tray')) {
          styleRef.current = s.style;
          setStyle(s.style);
          saveBuddyStyle(s.style);
        }
        // App.tsx or main can switch the buddy off; re-read so the switch follows.
        syncEnabledToPreference();
      },
    );
    return () => { alive = false; off?.(); };
  }, []);


  // Ignore stale answers so on-then-off can't end with the buddy shown.
  const applyGeneration = useRef(0);

  const applyEnabled = useCallback(async (next: boolean) => {
    const generation = ++applyGeneration.current;
    setEnabled(next);
    setShowError(null);
    const before = localStorage.getItem('youcoded-buddy-enabled') === '1';
    localStorage.setItem('youcoded-buddy-enabled', next ? '1' : '0');
    if (!next) {
      window.claude.buddy?.hide?.();
      return;
    }
    // Main can refuse (Wayland without helper); then the switch must not stay on.
    let refusal: { ok: boolean; reason?: string; unanswered?: boolean } | void;
    try {
      refusal = await window.claude.buddy?.show?.(styleRef.current);
      if (generation !== applyGeneration.current) return; // the user changed their mind
    } catch {
      // A throwing bridge (stubs) isn't a refusal.
      return;
    }
    if (refusal && refusal.ok === false) {
      // KDE not answering is no verdict: the saved choice goes back to what it was.
      const stays = !!refusal.unanswered && before;
      setEnabled(stays);
      localStorage.setItem('youcoded-buddy-enabled', stays ? '1' : '0');
      // Main's sentence as written.
      if (refusal.reason) setShowError(refusal.reason);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = !enabled;
    // Where windows can't move, ask before adding the helper (it changes KDE settings).
    if (next && helper?.needed && helper.supported && !helper.installed) {
      setInstallError(null);
      setConsent(true);
      return;
    }
    void applyEnabled(next);
  }, [enabled, helper, applyEnabled]);

  const addHelper = useCallback(async () => {
    setInstalling(true);
    setInstallError(null);
    try {
      const r = await window.claude.buddy?.installHelper?.();
      if (r?.ok) {
        // Keep the known needed/supported.
        setHelper((h) => ({ ...(h ?? { needed: true, supported: true }), installed: true }));
        setConsent(false);
        setInstalling(false); // this component stays mounted: after Remove, the card comes back
        await applyEnabled(true);
        return;
      }
    } catch { /* falls through to the same message */ }
    // Success included: removing the helper brings this button back, and it must be pressable.
    finally { setInstalling(false); }
    // Cause unknown, so don't guess.
    setInstallError("Couldn't add the helper to your KDE settings.");
  }, [applyEnabled]);

  // Removal (an AppImage has no uninstall step). Also switches the buddy off where the helper
  // is what makes it movable.
  const removeHelper = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      const r = await window.claude.buddy?.removeHelper?.();
      if (r?.ok) {
        // Keep needed/supported: this also runs on X11.
        setHelper((h) => ({ ...(h ?? { needed: false, supported: false }), installed: false }));
        if (helper?.needed) await applyEnabled(false);
        setRemoving(false);
        return;
      }
    } catch { /* falls through to the same message */ }
    setRemoving(false);
    // Cause unknown, so don't guess.
    setRemoveError("Couldn't remove the helper from your KDE settings.");
  }, [applyEnabled, helper]);

  // Switching style while on swaps it live.
  const changeStyle = useCallback((next: BuddyStyle) => {
    styleRef.current = next;
    setStyle(next);
    saveBuddyStyle(next);
    if (enabled) void applyEnabled(true);
  }, [enabled, applyEnabled]);

  const showNow = useCallback(() => {
    // Via applyEnabled so a refusal is handled.
    void applyEnabled(true);
  }, [applyEnabled]);

  // All false where no helper is needed; Remove helper follows `installed` alone.
  const helperUnsupported = !!helper?.needed && !helper.supported && !helper.unanswered;
  const canRemoveHelper = !!helper?.installed;

  // Unsupported: not "Off", which invites a switch that can't work.
  const status = helperUnsupported
    ? 'Not yet supported on this desktop'
    : !enabled
    ? 'Off'
    : dismissed
    ? 'Hidden until restart'
    : style === 'tray'
    ? `On — in your ${trayPlaceName(platform)}`
    : 'On — floating on your desktop';

  // Hidden on remote/Android. After all hooks.
  if (!isDesktopShell()) return null;

  return (
    <>
      <SettingRow
        icon={<BuddyIcon />}
        title="Buddy floater"
        description={status}
        // The row stays mounted: clear old warnings.
        onClick={() => { setRemoveError(null); setShowError(null); setOpen(true); }}
      />

      {/* maxHeight="none": default 80vh would clip the taller states. */}
      <Dialog screen="settings/buddy"
        open={open}
        onClose={() => setOpen(false)}
        title="Buddy floater"
        size="prompt"
        scrollBody={false}
      >
            {/* Asked when switched on: yes writes into KDE settings. */}
            {consent ? (
              <div className="px-4 py-4 space-y-3">
                <div className="text-sm font-medium text-fg">Let the buddy be moved?</div>
                <div className="text-xs text-fg-dim leading-relaxed">
                  On Linux, apps aren&rsquo;t allowed to move their own windows. YouCoded can add a
                  small helper to your KDE settings that moves it on the buddy&rsquo;s behalf.
                  Without this helper, the buddy floater cannot be enabled.
                  <br /><br />
                  {/* Approved wording: don't reword without review. */}
                  It only ever touches the buddy&rsquo;s own window. You can remove it again any
                  time from this menu.
                </div>
                {installError && <Callout tone="warning">{installError}</Callout>}
                <div className="flex gap-2 pt-1">
                  <Button onClick={addHelper} disabled={installing}>
                    {installing ? 'Adding\u2026' : 'Add helper'}
                  </Button>
                  <Button variant="ghost" onClick={() => setConsent(false)}>Not now</Button>
                </div>
              </div>
            ) : (
            <div className="px-4 py-4 space-y-2">
              {/* Unsupported helper: read-only row. */}
              {helperUnsupported ? (
                <SettingRow
                  variant="item"
                  title="Show buddy floater"
                  description="Not yet supported on this desktop. The buddy needs KDE Plasma on Linux — other desktops do not let apps place their own windows."
                  disabled
                />
              ) : (
                <SettingRow
                  variant="item"
                  title="Show buddy floater"
                  description={
                    <>
                      A small always-on-top mascot that stays visible even when the app is minimized.
                      {enabled && dismissed && (
                        <>
                          <br />
                          <span className="inline-flex items-center gap-1.5 mt-1">
                            Hidden until restart
                            {/* Secondary actions are outlined. */}
                            <Button variant="secondary" size="sm" onClick={showNow}>Show now</Button>
                          </span>
                        </>
                      )}
                    </>
                  }
                  control={<Toggle enabled={enabled} onToggle={toggle} label="Show buddy floater" />}
                />
              )}

              {!helperUnsupported && <BuddyStyleRow style={style} platform={platform} onChange={changeStyle} />}

              {/* Main's own refusal sentence. */}
              {showError && <Callout tone="warning">{showError}</Callout>}

              {/* Gated on `installed` alone: after moving to X11 it is otherwise unremovable. */}
              {canRemoveHelper && (
                <>
                  {removeError && <Callout tone="warning">{removeError}</Callout>}
                  {/* Lone follow-up action: full width, outlined. */}
                  <Button variant="secondary" onClick={removeHelper} disabled={removing} className="w-full">
                    {removing ? 'Removing\u2026' : 'Remove KDE helper'}
                  </Button>
                </>
              )}
            </div>
            )}
      </Dialog>
    </>
  );
}
