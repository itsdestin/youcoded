// Settings → Buddy floater: the row and its popup.
import { useState, useEffect, useCallback, useRef } from 'react';
import { useCurrentPlatform } from '../platform';
import { useScreenOpen } from '../shoot-mode';
// The Linux/KDE helper's three-state answer, typed centrally so this popup and App.tsx's launch path agree on `needed`.
import type { BuddyHelperStatus, BuddyStyle } from '../../shared/types';
import { BuddyStyleRow, readBuddyStyle, saveBuddyStyle, trayPlaceName } from './BuddyStyleRow';
import { Toggle } from './settings-toggle';
import { Button, Dialog, SettingRow, Callout } from './ui';

// Row and popup for the buddy. Off by default, kept in localStorage['youcoded-buddy-enabled']; App.tsx reads it on
// launch to show the buddy.
function BuddyIcon() {
  // Simplified outline mascot silhouette (rounded head + dot eyes + arm/leg
  // stubs) — deliberately NOT the full WelcomeAppIcon/AppIcon/ThemeMascot
  // illustration, which is too detailed for a 16px monochrome row icon.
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

// Remote screens' buddy methods throw (`?.` only guards existence), so the row is drawn only with
// window.claude.window, which only Electron has. getPlatform() cannot tell.
const isDesktopShell = () => !!(window as any).claude?.window;

// tests/buddy-helper-states.test.tsx drives the helper's three states through this component.
export default function BuddyButton() {
  const [enabled, setEnabled] = useState<boolean>(() =>
    localStorage.getItem('youcoded-buddy-enabled') === '1',
  );
  // The preference is the single source of truth, and this row is not its only
  // writer — see the status-broadcast effect below for the full list.
  const syncEnabledToPreference = useCallback(() => {
    setEnabled(localStorage.getItem('youcoded-buddy-enabled') === '1');
  }, []);
  // How the buddy appears: floating mascot, or a taskbar / menu bar icon. The ref lets the stable applyEnabled send
  // the latest choice.
  const [style, setStyle] = useState<BuddyStyle>(readBuddyStyle);
  const styleRef = useRef(style);
  // The bar's hide button dismisses the buddy for this run only; main broadcasts the change so this row updates live.
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/buddy', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // Gates the KDE helper lookup below. The real OS platform, not the app-shell
  // 'electron'/'android'/'browser' axis in ../platform, because it must not fire
  // on Windows or macOS desktop builds.
  const platform = useCurrentPlatform();

  // Linux/KDE helper. needed: this app cannot move its own windows. supported: a helper could work here. installed:
  // it is loaded. Gate on `needed`, never `supported` alone (false on X11, where the buddy works).
  const [helper, setHelper] = useState<BuddyHelperStatus | null>(null);
  const [consent, setConsent] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  // Removing the helper has its own flags: it must not share a spinner or error line with installing.
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Why the buddy would not appear, in the main process's own words (it is what refuses). Cleared on the next
  // attempt.
  const [showError, setShowError] = useState<string | null>(null);

  // Re-asked each time the popup opens: `supported` can be wrong once (a DBus timeout at boot), and this row stays
  // mounted for the whole session.
  useEffect(() => {
    if (!isDesktopShell() || platform !== 'linux' || !open) return;
    let alive = true;
    window.claude.buddy?.helperStatus?.()
      .then((h: BuddyHelperStatus) => { if (alive) setHelper(h); })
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
        // WHY: the taskbar icon's own menu can switch back to floating from
        // main. Save it here so Settings and the next launch agree with what's
        // on screen. Only while visible — a hidden buddy's style isn't a choice.
        if (s?.visible && (s.style === 'floating' || s.style === 'tray')) {
          styleRef.current = s.style;
          setStyle(s.style);
          saveBuddyStyle(s.style);
        }
        // Re-read the preference on every broadcast: App.tsx (a refused launch) and main (the KDE script stopping)
        // both turn the buddy off, and the switch must not stay on with nothing on screen.
        syncEnabledToPreference();
      },
    );
    return () => { alive = false; off?.(); };
  }, []);


  // Switching on awaits a DBus round trip. A generation counter ignores a stale answer, so on-then-off cannot end
  // with the buddy on screen.
  const applyGeneration = useRef(0);

  const applyEnabled = useCallback(async (next: boolean) => {
    const generation = ++applyGeneration.current;
    setEnabled(next);
    setShowError(null);
    localStorage.setItem('youcoded-buddy-enabled', next ? '1' : '0');
    if (!next) {
      window.claude.buddy?.hide?.();
      return;
    }
    // Switching on awaits main, which can refuse (Wayland with no helper: the buddy could not be dragged); the switch
    // must not stay on.
    let refusal: { ok: boolean; reason?: string } | void;
    try {
      refusal = await window.claude.buddy?.show?.(styleRef.current);
      if (generation !== applyGeneration.current) return; // the user changed their mind
    } catch {
      // A throwing bridge (remote/Android stubs) is not a refusal, and this
      // control does not render there anyway — leave the switch as the user set
      // it rather than snapping it back for a reason we cannot name.
      return;
    }
    if (refusal && refusal.ok === false) {
      setEnabled(false);
      localStorage.setItem('youcoded-buddy-enabled', '0');
      // Main's own sentence, shown as written (docs/error-message-standards.md).
      if (refusal.reason) setShowError(refusal.reason);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = !enabled;
    // Where the app cannot move its windows, switching on first asks to add the helper, which changes the user's KDE
    // settings. Gated on `needed`: X11 and XWayland users must not be stopped.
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
        // Keep the `needed`/`supported` already known rather than rebuilding them.
        setHelper((h) => ({ ...(h ?? { needed: true, supported: true }), installed: true }));
        setConsent(false);
        await applyEnabled(true);
        return;
      }
    } catch { /* falls through to the same honest message */ }
    // Clear `installing` before showing the error, so "Add helper" can be pressed again.
    setInstalling(false);
    // Non-committal on purpose (docs/error-message-standards.md): we know the
    // install did not succeed, we do not know why, so we do not guess a cause.
    setInstallError("Couldn't add the helper to your KDE settings.");
  }, [applyEnabled]);

  // The user can remove the helper here (an AppImage has no uninstall step). The buddy is switched off too, but only
  // where the helper is what makes it movable.
  const removeHelper = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      const r = await window.claude.buddy?.removeHelper?.();
      if (r?.ok) {
        // Keep `needed`/`supported` as they are: this also runs where no helper is needed (added on Wayland, now on
        // X11).
        setHelper((h) => ({ ...(h ?? { needed: false, supported: false }), installed: false }));
        if (helper?.needed) await applyEnabled(false);
        setRemoving(false);
        return;
      }
    } catch { /* falls through to the same honest message */ }
    setRemoving(false);
    // Same shape as the install failure above, and for the same reason: we know
    // it did not succeed and we do not know why, so we say exactly that and
    // nothing more (docs/error-message-standards.md).
    setRemoveError("Couldn't remove the helper from your KDE settings.");
  }, [applyEnabled, helper]);

  // Switching style while the buddy is on swaps it live (main tears the old
  // presentation down first); while off it's just remembered for next time.
  const changeStyle = useCallback((next: BuddyStyle) => {
    styleRef.current = next;
    setStyle(next);
    saveBuddyStyle(next);
    if (enabled) void applyEnabled(true);
  }, [enabled, applyEnabled]);

  const showNow = useCallback(() => {
    // Through applyEnabled, so a refusal is handled as it is at the switch.
    void applyEnabled(true);
  }, [applyEnabled]);

  // The helper's three states, read once. All false where no helper is needed, so the popup looks as if no helper
  // existed; Remove helper follows `installed` alone.
  const helperUnsupported = !!helper?.needed && !helper.supported;
  const canRemoveHelper = !!helper?.installed;

  // Where the helper cannot run the buddy is unavailable, not "Off": Off would invite a switch that cannot work.
  const status = helperUnsupported
    ? 'Not yet supported on this desktop'
    : !enabled
    ? 'Off'
    : dismissed
    ? 'Hidden until restart'
    : style === 'tray'
    ? `On — in your ${trayPlaceName(platform)}`
    : 'On — floating on your desktop';

  // Desktop-only control: hidden on remote/Android, where every buddy method
  // throws. Placed after all hooks so hook order stays unconditional.
  if (!isDesktopShell()) return null;

  return (
    <>
      <SettingRow
        icon={<BuddyIcon />}
        title="Buddy floater"
        description={status}
        // Cleared on the way in: this row stays mounted, so an old warning would otherwise greet a fresh popup.
        onClick={() => { setRemoveError(null); setShowError(null); setOpen(true); }}
      />

      {/* maxHeight="none": with no scroll container, the default 80vh would clip the taller states. */}
      <Dialog screen="settings/buddy"
        open={open}
        onClose={() => setOpen(false)}
        title="Buddy floater"
        size="prompt"
        scrollBody={false}
      >
            {/* Descriptions sit in the left column; the carded rows need no divider. */}
            {/* The one-time ask happens when the buddy is switched on: saying yes writes into the user's KDE
                settings. */}
            {consent ? (
              <div className="px-4 py-4 space-y-3">
                <div className="text-sm font-medium text-fg">Let the buddy be moved?</div>
                <div className="text-xs text-fg-dim leading-relaxed">
                  On Linux, apps aren&rsquo;t allowed to move their own windows. YouCoded can add a
                  small helper to your KDE settings that moves it on the buddy&rsquo;s behalf.
                  Without this helper, the buddy floater cannot be enabled.
                  <br /><br />
                  {/* This wording is owner-approved; do not reword it without a new review. */}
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
              {/* A small popup with a single card needs no label. */}
              {/* Where the helper cannot run the buddy cannot be positioned, so the row is read-only and says so. */}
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
                            {/* WHY outlined, not bare text (guide: secondary actions are outlined) */}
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

              {/* The app refused to show the buddy; the sentence is main's own. */}
              {showError && <Callout tone="warning">{showError}</Callout>}

              {/* Undo for "Add helper", shown only while the helper is installed. Gated on `installed` alone: after
                  a move to X11 it is otherwise only removable by hand. */}
              {canRemoveHelper && (
                <>
                  {removeError && <Callout tone="warning">{removeError}</Callout>}
                  {/* A lone follow-up action is a full-width outlined button, naming which helper. */}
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
