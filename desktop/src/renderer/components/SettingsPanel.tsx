declare const __APP_VERSION__: string;
// Baked in by Vite from YOUCODED_BUILD_CHANNEL. '' for release builds, 'BETA'
// for desktop-test-build.yml artifacts. See src/shared/version-line.ts.
declare const __BUILD_CHANNEL__: string;
import WallpaperBackdrop from './WallpaperBackdrop';
import './SettingsDrawer.css';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { isAndroid, getCapabilities, useCurrentPlatform } from '../platform';
import { prefersTouchInput } from '../utils/touch-input';
import ThemeScreen from './ThemeScreen';
import SyncSection from './SyncPanel';
import { InfoIconButton } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';
import { useScrollFade } from '../hooks/useScrollFade';
import { Scrim } from './overlays/Overlay';
import { useEscClose } from '../hooks/use-esc-close';
import { PhonePlaceFoot } from './header/phone-place-nav';
import { usePhoneNoChatYet } from './header/phone-first-session';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import AboutPopup from './AboutPopup';
import { HelpPopup } from './HelpPopup';
import { BugReportPopup } from './development/BugReportPopup';
import type { ReportContext } from './development/ReportDesign';
import { workbenchReportContext } from '../ticket-practice';
import { memoWhileClosed } from './memo-while-closed';
import { ContributePopup } from './development/ContributePopup';
import PerformanceButton from './PerformanceButton';
import AccountSection from './AccountSection';
import { DonateConfirm } from './DonateConfirm';
import AssistantSettingsRow from './assistant-settings/AssistantSettings';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import type { AssistantDefaults } from './assistant-settings/pages';
import { useAndroidSettingsData } from './android-settings-data';
import { formatVersionLine } from '../../shared/version-line';
// The Linux/KDE buddy helper's three-state answer. Typed centrally so the popup
// and the launch path in App.tsx cannot drift apart on what `needed` means.
import type { BuddyHelperStatus, BuddyStyle } from '../../shared/types';
import { BuddyStyleRow, readBuddyStyle, saveBuddyStyle, trayPlaceName } from './BuddyStyleRow';
import { Button, CARD_LEVEL_1, CloseButton, Slider, TextInput, RadioGroup, SegmentedTabs, Dialog, SettingRow, Callout, ErrorState, SectionLabel } from './ui';
import { plainMessage } from '../utils/ipc-error';
import { useDefaultsSaver } from '../hooks/useDefaultsSaver';
import { useEditableSessionDefaults } from '../hooks/useSessionDefaults';
import RemoteAccessSettings from './RemoteAccessSettings';
import { useGuideReset } from './guide/guide-events';

// Both are Vite `define` substitutions, so they're constants at module scope.
// The typeof guard covers paths where the define isn't applied (unit tests).
const desktopVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';
const desktopChannel = typeof __BUILD_CHANNEL__ !== 'undefined' ? __BUILD_CHANNEL__ : '';

interface Props {
  open: boolean;
  onClose: () => void;
  onSendInput: (text: string) => void;
  /** Run a slash command through the slash dispatcher — the path that reaches a
   *  native session's harness. onSendInput pipes raw text at a PTY those
   *  sessions do not have, which is why the theme-build button was dead there. */
  onRunCommand?: (command: string) => void;
  hasActiveSession: boolean;
  // Task 10: Settings → Specialists needs the active conversation's working
  // folder so the roster it shows includes that project's OWN .claude/agents
  // specialists, not just the two global sources. Undefined when there is no
  // active session — the section just shows the global sources then.
  // Desktop-only (see the DesktopSettings-only render below).
  activeSessionCwd?: string;
  onOpenThemeMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  // Opens Claude Code's preferences popup (/config). Consumed by the Model
  // Providers popup's Claude Code section. Desktop-only.
  onOpenClaudePreferences?: () => void;
  syncAutoOpen?: boolean;
  onSyncAutoOpenHandled?: () => void;
  // Deep-link the Model Providers popup open on panel mount — used by the
  // provider-error bubble's "Open settings" jump. Desktop-only (the Model
  // Providers section isn't mounted in AndroidSettings).
  providersAutoOpen?: boolean;
  onProvidersAutoOpenHandled?: () => void;
  specialistsAutoOpen?: boolean;
  onSpecialistsAutoOpenHandled?: () => void;
  // Help & feedback → "Show me around" replays the buddy's tour (first-run
  // guide design 2026-09-10 §1.6). Desktop-only: the tour does not ship on the
  // phone or in the browser, so those variants leave it undefined and the row
  // just closes the popup.
  onShowMeAround?: () => void;
}

// ─── Keyboard Shortcuts reference popup ──────────────────────────────────────

// WHY groups (nothing-bare#NB-3/NB-4): a label above every card, never a card straight
// under the popup title, and the table split into small labelled groups.
const SHORTCUT_GROUPS: { label: string; rows: { keys: string; description: string }[] }[] = [
  { label: 'Views', rows: [
    { keys: 'Ctrl + `', description: 'Toggle between chat and terminal' },   // P-7: 'view' trimmed so the label holds one line at 420px
    { keys: 'Ctrl + O', description: 'Expand / collapse all tool cards' },
    { keys: 'Arrow Up/Down', description: 'Scroll chat view' },
  ] },
  { label: 'Sessions', rows: [
    { keys: 'Shift (hold)', description: 'Open session switcher' },
    { keys: 'Shift + Arrow Up/Down', description: 'Navigate between sessions' },
    { keys: 'Shift (release)', description: 'Switch to highlighted session' },
  ] },
  { label: 'Writing messages', rows: [
    { keys: 'Enter', description: 'Send message' },
    { keys: 'Shift + Enter', description: 'Insert newline in input' },
    { keys: '/', description: 'Open skill/command drawer' },
    { keys: 'Escape', description: 'Close drawer or modal' },
  ] },
  { label: 'Modes and prompts', rows: [
    { keys: 'Shift + Tab', description: 'Cycle permission mode' },
    { keys: 'Shift + Space', description: 'Cycle model' },
    { keys: 'Arrow Left/Right', description: 'Cycle permission prompt buttons' },
  ] },
];

function ShortcutsPopup({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEscClose(open, onClose);
  if (!open) return null;
  return createPortal(
    <>
      {/* P-8/P-7 (2026-08-28): was size="prompt" (340px) with its own header and
          scrollBody={false} — at that width four labels wrapped to two lines AND
          the last three of the thirteen rows fell outside the dialog's 476px cap
          with no scroll region anywhere, so they could never be read. The shared
          header + scrolling body (scrollBody defaults true) fixes the reachability;
          "panel" (420px) stops the wrapping. The grid keeps the key chips in their
          own column so a long label can never push one out of line. */}
      <Dialog screen="settings/shortcuts" open onClose={onClose} size="panel" title="Keyboard shortcuts">
        {SHORTCUT_GROUPS.map((g) => (
          <section key={g.label}>
            <SectionLabel className="mb-2">{g.label}</SectionLabel>
            <div className={`${CARD_LEVEL_1} px-3 py-1.5 grid grid-cols-[1fr_auto] gap-x-3 items-center`}>
              {g.rows.map(({ keys, description }) => (
                <React.Fragment key={keys}>
                  <span className="text-2xs text-fg-dim py-1.5">{description}</span>
                  <kbd className="justify-self-end text-3xs font-mono text-fg-2 bg-inset border border-edge-dim rounded px-1.5 py-0.5">{keys}</kbd>
                </React.Fragment>
              ))}
            </div>
          </section>
        ))}
      </Dialog>
    </>,
    document.body
  );
}

function SettingsPanel({ open, onClose, onSendInput, onRunCommand, hasActiveSession, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, specialistsAutoOpen, onSpecialistsAutoOpenHandled, onShowMeAround }: Props) {
  useEscClose(open, onClose);
  // Phone layout: Settings is a page pushed from the full-screen menu, not the desktop drawer (render below).
  const phone = usePhoneLayout();
  const noChatYet = usePhoneNoChatYet();
  // Slide polish: track animation window so CSS can reduce backdrop-filter cost
  // and suppress scrollbar-thumb while the 300ms transform is running. Also
  // keeps the Scrim mounted during the close animation so it can fade out
  // instead of popping. `hasOpened` prevents the first render from showing a
  // stale scrim before the user has ever opened the panel.
  const [animating, setAnimating] = useState(false);
  const [hasOpened, setHasOpened] = useState(open);
  const outerScrollRef = useScrollFade<HTMLDivElement>();
  // The phone's tab bar is drawn only while Settings is open or sliding out (hidden means idle, performance rule 2:
  // the panel stays mounted closed). Set during render on open, so it is there in the first open frame; dropped once
  // the 300ms slide out is over.
  const [footOn, setFootOn] = useState(open);
  if (open && !footOn) setFootOn(true);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => setFootOn(false), 350);
    return () => clearTimeout(t);
  }, [open]);
  useEffect(() => {
    if (open) setHasOpened(true);
    setAnimating(true);
    // Fallback timer in case transitionend doesn't fire (e.g., tab backgrounded).
    const t = setTimeout(() => setAnimating(false), 350);
    return () => clearTimeout(t);
  }, [open]);

  const scrimVisible = hasOpened && (open || animating);

  return (
    <>
      {/* Backdrop — L1 drawer scrim, theme-driven via <Scrim>. Kept mounted
          through the close animation so opacity can fade rather than pop. */}
      {scrimVisible && (
        <Scrim
          layer={1}
          onClick={onClose}
          // The phone's swipe-away (usePhonePlaceSwipe) finds this dimming layer as the element just before the panel
          // and fades it with the finger: keep the two next to each other.
          style={{
            WebkitAppRegion: 'no-drag',
            opacity: open ? 1 : 0,
            transition: 'opacity 300ms ease-out',
            pointerEvents: open ? 'auto' : 'none',
          } as React.CSSProperties}
        />
      )}

      {/* Panel — outer handles slide animation (transform), inner carries
          .settings-drawer glass. backdrop-filter on a transformed element
          breaks sampling in Chrome; moving it to an untransformed child
          is the common workaround. `will-change: transform` promotes the
          layer up front so the first frame doesn't hitch on layer creation.
          `data-animating` drives CSS that reduces backdrop-filter cost and
          hides the scrollbar-thumb during the slide (both ramp back in via
          CSS transitions on transitionend). */}
      <div
        // max-sm:w-full — below 640px this becomes a full-screen page rather
        // than a 320px drawer. The flat w-80 was most of the "settings look
        // odd on mobile" problem: its own child popups already clamp to
        // min(380px, 88vw), so on a phone they rendered WIDER than the drawer
        // that launched them and straddled it, visually detached from the row
        // that was tapped. Full-width makes the drawer the widest surface again.
        // WHY phone-page-shell and the right-hand side on a phone (Destin, 2026-12-09: Settings "feels like it just
        // links into the desktop settings slide"): there it is a page pushed from the menu, so it comes in from the
        // right as the menu leaves to the left, on the same curve and speed (globals.css → "Phone pages"), and Back
        // sends it out to the right as the menu returns. A computer keeps the left-hand drawer.
        data-tab-scope
        className={`fixed top-0 left-0 h-full z-50 transform transition-transform duration-300 ease-out overlay-no-drag ${
          phone ? `w-full phone-page-shell phone-page ${open ? 'translate-x-0' : 'translate-x-full'}` : `w-80 max-sm:w-full ${open ? 'translate-x-0' : '-translate-x-full'}`
        }`}
        style={{ WebkitAppRegion: 'no-drag', willChange: 'transform' } as React.CSSProperties}
        onTransitionEnd={(e) => {
          if (e.propertyName === 'transform') setAnimating(false);
        }}
      >
        <div
          // WHY no right-hand line on a phone (Destin, 2026-12-10: Settings "has a visible margin/border on the right
          // side"): the line is the edge of the computer's side drawer; a phone's Settings fills the screen, so there
          // it was a stray line down the right edge.
          className={`settings-drawer flex flex-col h-full ${phone ? '' : 'border-r border-edge-dim'}`}
          data-animating={animating ? 'true' : undefined}
        >
          {phone && <WallpaperBackdrop />}
          {/* Header — sits outside the scrolling body so it doesn't fade when
              content scrolls. `settings-drawer-header` adds extra top padding
              on macOS so the title clears the native traffic lights (which
              sit at window top-left and can't be moved).

              Change 50 REVERSED (Destin, 2026-07-24, after seeing it in dev): the
              headerless drawer was approved on 2026-07-16 and built, then rejected
              on sight. Esc and click-outside do work, but the title row is what
              tells you WHICH drawer this is, and the ✕ is the affordance a
              non-technical user actually looks for. Design rule 12 therefore gets
              NO Settings-drawer exception — the drawer keeps its header like every
              other overlay. Do not re-delete this without asking.

              The ✕ itself does not revert: it comes back as the shared
              <CloseButton> rather than the bare `text-lg w-8 h-8` button it was,
              because every other closer in the app went through that component in
              tranche 2 (change 76). It also gains a focus ring and an accessible
              name — the old one announced as just "✕". */}
          {/* Phone layout (Destin, 2026-12-10: "update settings page so the header spacing/font size more closely
              resembles the youcoded tab"): the ☰ menu's head (dialog-header, min-h-12 px-3 py-2) and a title at its height. */}
          <div className={phone ? 'settings-drawer-header dialog-header shrink-0 flex items-center justify-between gap-2 min-h-12 px-3 py-2' : 'settings-drawer-header shrink-0 flex items-center justify-between px-4 py-3'}>
            {/* Phone (Destin, 2026-12-10: "i want the settings page to use the same X styling as the other tabs instead of a
                back arrow"): the title at left and the shared ✕ at right, as Projects, Pages and Games have (PhonePlaceTop).
                The ✕ goes back to the chat, as theirs do; the phone's back-swipe still returns to the menu. The header itself
                stays (Change 50 above). */}
            <h2 className={phone ? 'text-xl font-semibold text-fg truncate' : 'text-base font-medium text-fg'}>Settings</h2>
            {/* Hidden on a phone until the first chat exists: no chat to go back to (phone-first-session.tsx). */}
            {!(phone && noChatYet) && <CloseButton
              onClick={onClose}
              label={phone ? 'Back to chat' : 'Close settings'}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            />}
          </div>
          <ScreenMark name="settings" />

          {/* data-tab-push: the page the phone's tab bar pushes up under the head as it rises (PhoneTabBar). A wrapper, so
              its fade does not replace the list's own scroll fade. */}
          <div data-tab-push className="flex-1 min-h-0 flex flex-col">
          <div ref={outerScrollRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none settings-drawer-scroll flex-1">
            {isAndroid() ? (
              <AndroidSettings open={open} onClose={onClose} onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenThemeMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} syncAutoOpen={syncAutoOpen} onSyncAutoOpenHandled={onSyncAutoOpenHandled} providersAutoOpen={providersAutoOpen} onProvidersAutoOpenHandled={onProvidersAutoOpenHandled} />
            ) : (
              <DesktopSettings
                open={open}
                onClose={onClose}
                onSendInput={onSendInput}
                onRunCommand={onRunCommand}
                hasActiveSession={hasActiveSession}
                activeSessionCwd={activeSessionCwd}
                onOpenThemeMarketplace={onOpenThemeMarketplace}
                onPublishTheme={onPublishTheme}
                onOpenClaudePreferences={onOpenClaudePreferences}
                syncAutoOpen={syncAutoOpen}
                onSyncAutoOpenHandled={onSyncAutoOpenHandled}
                providersAutoOpen={providersAutoOpen}
                onProvidersAutoOpenHandled={onProvidersAutoOpenHandled}
                specialistsAutoOpen={specialistsAutoOpen}
                onSpecialistsAutoOpenHandled={onSpecialistsAutoOpenHandled}
                onShowMeAround={onShowMeAround}
              />
            )}
          </div>
          </div>
          {/* Phone: the tab bar at the foot, as under Projects, Pages and Games (Destin, 2026-12-10: "the bottom nav should
              still be visible at the bottom of settings, as it is for the other pages"). */}
          {phone && footOn && <PhonePlaceFoot current="settings" />}
        </div>
      </div>
    </>
  );
}

// ─── Toggle component (shared) ──────────────────────────────────────────────
// Lives in settings-toggle.tsx (2026-10-22 phone speed): AboutPopup and the beta-channel row import it, and importing it
// from this file pulled all of Settings into the startup download.
import { Toggle } from './settings-toggle';


// ─── Sound settings popout ────────────────────────────────────────────────

import {
  SOUND_MUTED_KEY, SOUND_VOLUME_KEY,
  STOCK_PRESETS, CUSTOM_SOUND_ID,
  getSelectedPresetId, setSelectedPresetId, playPreview,
  getCustomSoundPath, setCustomSoundPath, getCustomSoundDisplayName,
  isCategoryEnabled, setCategoryEnabled,
  type SoundCategory,
} from '../utils/sounds';
import { Tooltip } from './ui';

/** Preset selector — stock sounds + custom sound file option.
 *
 *  Selecting a sound PLAYS it. That is deliberate (Destin's call 2026-07-26):
 *  with one shared list behind a category toggle, "assign" and "audition" are
 *  the same intent, so a separate play button was just a second thing to aim
 *  at. The whole tile is the hit target — the radio is a visual mark, not the
 *  only place you can click. */
function PresetSelector({ selectedId, onSelect, customName }: {
  selectedId: string;
  onSelect: (id: string) => void;
  customName: string | null; // display name of the custom sound file, if set
}) {
  // Option ids in visual order, so RadioGroup's arrow keys walk the same list
  // the user sees. The custom entry only exists once a file has been picked.
  const optionIds = customName
    ? [...STOCK_PRESETS.map((p) => p.id), CUSTOM_SOUND_ID]
    : STOCK_PRESETS.map((p) => p.id);

  // K2: these are `item` rows — one of N being chosen between — with the Radio
  // in the icon slot (K3's "any option needs a description" form). SettingRow
  // renders the Radio and keeps the whole tile as the hit target.
  return (
    <RadioGroup
      options={optionIds}
      value={selectedId}
      onChange={onSelect}
      aria-label="Notification sound"
      className="space-y-2" /* WHY 8px: one gap between neighbouring boxes app-wide (popup-spacing SP-5) */
    >
      {STOCK_PRESETS.map((p) => (
        <SettingRow
          key={p.id}
          variant="item"
          title={p.label}
          // The tone signature is data, not prose — font-mono keeps the note
          // names aligned down the list.
          description={p.desc}
          descriptionClassName="text-fg-muted font-mono"
          selected={selectedId === p.id}
          onSelect={() => onSelect(p.id)}
          radioTabIndex={selectedId === p.id ? 0 : -1}
        />
      ))}
      {/* Custom sound — only present once the user has picked a file. */}
      {customName ? (
        <SettingRow
          variant="item"
          title={customName}
          // The only unbounded title in the app — a filename the user chose.
          truncateTitle
          description="Custom sound"
          selected={selectedId === CUSTOM_SOUND_ID}
          onSelect={() => onSelect(CUSTOM_SOUND_ID)}
          radioTabIndex={selectedId === CUSTOM_SOUND_ID ? 0 : -1}
        />
      ) : null}
    </RadioGroup>
  );
}

/** A single sound category section within the popout */
export function SoundCategorySection({ category, label, description, dotColor }: {
  category: SoundCategory;
  label: string;
  description: string;
  dotColor?: string; // Tailwind bg class for the status dot indicator
}) {
  const [enabled, setEnabled] = useState(() => isCategoryEnabled(category));
  const [presetId, setPresetId] = useState(() => getSelectedPresetId(category));
  const [customPath, setCustomPath] = useState(() => getCustomSoundPath(category));

  const handleToggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      setCategoryEnabled(category, next);
      return next;
    });
  }, [category]);

  // Selecting auditions it. Previously the only way to hear a stock sound was
  // to assign it, which was the bug; the fix is that assigning is now also how
  // you listen, rather than adding a second control to aim at.
  const handleSelect = useCallback((id: string) => {
    setPresetId(id);
    setSelectedPresetId(category, id);
    playPreview(id, category);
  }, [category]);

  // Pick a custom sound file via the system file picker
  const handlePickCustom = useCallback(async () => {
    try {
      const path = await window.claude.dialog.openSound();
      if (!path) return;
      setCustomSoundPath(category, path);
      setCustomPath(path);
      // Auto-select the custom sound after picking it
      setPresetId(CUSTOM_SOUND_ID);
      setSelectedPresetId(category, CUSTOM_SOUND_ID);
      // Preview it
      playPreview(CUSTOM_SOUND_ID, category);
    } catch { /* dialog cancelled or not available */ }
  }, [category]);

  // Clear custom sound
  const handleClearCustom = useCallback(() => {
    setCustomSoundPath(category, null);
    setCustomPath(null);
    // If custom was selected, fall back to first stock preset
    if (presetId === CUSTOM_SOUND_ID) {
      const fallback = STOCK_PRESETS[0].id;
      setPresetId(fallback);
      setSelectedPresetId(category, fallback);
    }
  }, [category, presetId]);

  const customName = customPath ? getCustomSoundDisplayName(customPath) : null;

  return (
    <section>
      {/* The category's name lives in the tab above; this row carries only its
          on/off switch and what it does. */}
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2 min-w-0">
          {dotColor && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor}`} />}
          <p className="text-3xs text-fg-muted">{description}</p>
        </div>
        <Toggle enabled={enabled} onToggle={handleToggle} label={label} />
      </div>
      {enabled && (
        <>
          <PresetSelector
            selectedId={presetId}
            onSelect={handleSelect}
            customName={customName}
          />
          {/* Custom sound controls. WHY gated on openInOs: the picker is the computer's own dialog; the phone has none
              (the button answered nothing). Same cell as the device table's file-pickers row. */}
          {getCapabilities().openInOs && <div className="flex items-center gap-2 mt-2">
            <Button variant="secondary" size="sm" onClick={handlePickCustom}>
              <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
              {customName ? 'Change file' : 'Custom sound'}
            </Button>
            {/* ghost, not danger-outline: this only clears a sound preference. */}
            {customName && (
              <Button
                variant="ghost"
                size="sm"
                onClick={handleClearCustom}
                title="Remove custom sound"
              >
                Remove
              </Button>
            )}
          </div>}
        </>
      )}
    </section>
  );
}

/** Per-category copy for the sound popup's toggle. Keyed so the tab, the
 *  description and the status dot can never drift apart. */
const SOUND_CATEGORY_META: Record<SoundCategory, { label: string; description: string; dotColor: string }> = {
  attention: {
    label: 'Needs attention',
    description: 'Plays when a session needs approval',
    dotColor: 'bg-red-400',
  },
  ready: {
    label: 'Response ready',
    description: 'Plays when a background session has a new response',
    dotColor: 'bg-blue-400',
  },
};

/** Sound settings — compact row that opens a popout modal (matches ThemeButton pattern) */
function SoundButton() {
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/sound', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // Which notification the shared sound list is currently editing.
  const [soundCategory, setSoundCategory] = useState<SoundCategory>('attention');
  const [muted, setMuted] = useState(() => {
    try { return localStorage.getItem(SOUND_MUTED_KEY) === '1'; } catch { return false; }
  });
  const [volume, setVolume] = useState(() => {
    try {
      const v = parseFloat(localStorage.getItem(SOUND_VOLUME_KEY) || '0.3');
      return isNaN(v) ? 0.3 : Math.max(0, Math.min(1, v));
    } catch { return 0.3; }
  });

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      try { localStorage.setItem(SOUND_MUTED_KEY, next ? '1' : '0'); } catch {}
      return next;
    });
  }, []);

  // Takes the number itself: the shared Slider hands its value over, not an input event.
  const setVolumeValue = useCallback((v: number) => {
    setVolume(v);
    try { localStorage.setItem(SOUND_VOLUME_KEY, String(v)); } catch {}
  }, []);

  // Summary text for the compact row
  const summaryParts: string[] = [];
  if (muted) { summaryParts.push('Muted'); }
  else { summaryParts.push(`${Math.round(volume * 100)}%`); }

  return (
    <>
      <SettingRow
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            {muted ? (
              <>
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <line x1="23" y1="9" x2="17" y2="15" />
                <line x1="17" y1="9" x2="23" y2="15" />
              </>
            ) : (
              <>
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                {volume > 0.5 && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
              </>
            )}
          </svg>
        }
        title="Sound"
        description={summaryParts.join(' · ')}
        onClick={() => setOpen(true)}
      />

      <Dialog screen="settings/sound"
        open={open}
        onClose={() => setOpen(false)}
        title="Sound & notifications"
        size="panel"
      >
                {/* Master volume */}
                <section>
                  {/* WHY SectionLabel (fix batch 2): the guide's small label — normal case, no spaced-out capitals. */}
                  <SectionLabel className="mb-2">Volume</SectionLabel>
                  <div className={`${CARD_LEVEL_1} px-3 py-2.5 flex items-center gap-3`}>{/* WHY a card: nothing bare on the popup (popup-spacing SP-1; Remote access) */}
                    {/* Mute toggle */}
                    <button onClick={handleToggleMute} className="text-fg-muted hover:text-fg shrink-0">
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
                        {muted ? (
                          <>
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                            <line x1="23" y1="9" x2="17" y2="15" />
                            <line x1="17" y1="9" x2="23" y2="15" />
                          </>
                        ) : (
                          <>
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                          </>
                        )}
                      </svg>
                    </button>
                    {/* WHY the shared Slider (Destin, submit-ticket-5#ST5-5: "use for volume too"). */}
                    <Slider min={0} max={1} step={0.05} value={volume} aria-label="Volume"
                      aria-valuetext={`${Math.round(volume * 100)}%`} onChange={setVolumeValue} />
                    <span className="text-3xs text-fg-muted w-8 text-right">{Math.round(volume * 100)}%</span>
                  </div>
                </section>

                {/* One shared sound list behind a category toggle, rather than
                    two independent lists of the same 15 presets stacked on top
                    of each other. `key` remounts the section on switch so its
                    useState initializers re-read that category's saved values. */}
                <section>
                  {/* WHY SectionLabel (fix batch 2): the guide's small label — normal case, no spaced-out capitals. */}
                  <SectionLabel className="mb-2">Notification</SectionLabel><div className={`${CARD_LEVEL_1} p-3`}>{/* WHY: tabs, switch and sound list are one idea, so one card (SP-1) */}
                  <SegmentedTabs
                    variant="contained"
                    aria-label="Notification type"
                    value={soundCategory}
                    onChange={(id) => setSoundCategory(id as SoundCategory)}
                    tabs={[
                      { id: 'attention', label: 'Needs attention' },
                      { id: 'ready', label: 'Response ready' },
                    ]}
                    className="mb-3"
                  />
                  <SoundCategorySection
                    key={soundCategory}
                    category={soundCategory}
                    label={SOUND_CATEGORY_META[soundCategory].label}
                    description={SOUND_CATEGORY_META[soundCategory].description}
                    dotColor={SOUND_CATEGORY_META[soundCategory].dotColor}
                  /></div>
                </section>
      </Dialog>
    </>
  );
}

// ─── Tier selector popup (Android) ────────────────────────────────────────

// ─── Theme popup button ────────────────────────────────────────────────────

/** Compact "Appearance" row — opens ThemeScreen in a centered popup modal */
function ThemeButton({ onSendInput, onRunCommand, onOpenMarketplace, onPublishTheme }: { onSendInput?: (text: string) => void; onRunCommand?: (command: string) => void; onOpenMarketplace?: () => void; onPublishTheme?: (slug: string) => void }) {
  const { activeTheme } = useTheme();
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/appearance', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // The first-run tour moving on closes this dialog (guide-events.ts).
  useGuideReset(useCallback(() => setOpen(false), []));
  // ThemeScreen fills this Dialog but does not own it, so it cannot reach the
  // shell's header. Both view flags live here and drive title/onBack; the
  // component gets it back as a prop (K12). The theme editor view that used to share
  // this header was removed (appearance-questions AQ-1, 2026-10-01).
  const [showInfo, setShowInfo] = useState(false);
  useScreenOpen('settings/appearance/about', () => setShowInfo(true));

  const { canvas, panel, inset, accent } = activeTheme.tokens;

  return (
    <>
      <div data-guide-anchor="appearance">
      <SettingRow
        icon={
          <div className="flex rounded-sm overflow-hidden w-full h-full">
            <div style={{ flex: 1, background: canvas }} />
            <div style={{ flex: 1, background: panel }} />
            <div style={{ flex: 1, background: inset }} />
            <div style={{ flex: 1, background: accent }} />
          </div>
        }
        title="Appearance"
        description={activeTheme.name}
        onClick={() => setOpen(true)}
        // data-guide-anchor (wrapper): the tour's "make it yours" stop presses
        // this row so the theme grid it rings is really open.
      />
      </div>

      {/* D1: one header for all three of ThemeScreen's views. */}
      <Dialog screen="settings/appearance"
        open={open}
        onClose={() => setOpen(false)}
        title={
          showInfo ? 'About Appearance'
            : 'Appearance' // holds Look + Effects too since 2026-09-24, not only themes
        }
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={!showInfo ? <InfoIconButton onClick={() => setShowInfo(true)} /> : undefined}
        aria-label="Appearance"
        // A panel, not a document. Its theme cards are a 6px gradient strip and
        // a truncated name -- there is no canvas to size for, so the grid sets
        // no meaningful width floor. At panel width the 2-up cards are 194px,
        // which is ample for a strip plus a label and two 20px icons. Sizing it
        // as a document made it 600px wide for content that needed none of it.
        size="panel"
        fill
      >
        {showInfo && <ScreenMark name="settings/appearance/about" />}
        <ThemeScreen
          onClose={() => setOpen(false)}
          onSendInput={onSendInput}
          onRunCommand={onRunCommand}
          onOpenMarketplace={onOpenMarketplace}
          onPublishTheme={(slug) => { setOpen(false); onPublishTheme?.(slug); }}
          showInfo={showInfo}
        />
      </Dialog>
    </>
  );
}

// ─── Buddy floater button ──────────────────────────────────────────────────
// Row + popup that controls the buddy mascot window: off by default, persists
// via localStorage['youcoded-buddy-enabled'] (matches theme/font persistence
// pattern). Toggling fires window.claude.buddy.show/hide; App.tsx also reads
// the flag on mount to auto-show if previously enabled. Follows the same
// row-opens-popup pattern as Sound/Appearance/Remote access instead of being
// a bare checkbox — see docs/archive/specs/2026-07-15-settings-panel-card-redesign-design.md.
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

// Fix: the buddy floater is desktop-Electron only, and every buddy method on
// remote-shim is an error-THROWING stub — `?.` guards existence, not throwing,
// so getStatus() below threw straight out of the mount effect (synchronously,
// before .catch could ever attach) and took the app down via RootErrorBoundary.
// Rather than sprinkle try/catch over four call sites, don't render a
// desktop-only control on clients that can't use it. window.claude.window is
// the Electron-only surface the shim deliberately omits; getPlatform() is not
// usable because a remote client's platform varies ('browser' on a touch-first
// phone, the host's 'desktop' on a mouse-first browser, 'android' when paired).
const isDesktopShell = () => !!(window as any).claude?.window;

// Exported for tests/buddy-helper-states.test.tsx, which drives design §4's
// three-state table through this component directly. Rendering the whole
// SettingsPanel to reach one popup would pull in every other settings screen.
export function BuddyButton() {
  const [enabled, setEnabled] = useState<boolean>(() =>
    localStorage.getItem('youcoded-buddy-enabled') === '1',
  );
  // The preference is the single source of truth, and this row is not its only
  // writer — see the status-broadcast effect below for the full list.
  const syncEnabledToPreference = useCallback(() => {
    setEnabled(localStorage.getItem('youcoded-buddy-enabled') === '1');
  }, []);
  // How the buddy appears: the floating mascot, or an icon in the taskbar /
  // menu bar that opens the same chat (Destin 2026-10-02). Renderer-owned like
  // the on/off preference; passed to show() every time. The ref lets
  // applyEnabled (a stable callback) always send the latest choice.
  const [style, setStyle] = useState<BuddyStyle>(readBuddyStyle);
  const styleRef = useRef(style);
  // "Hidden until restart": the bar's hide button dismisses the buddy for
  // this run only (localStorage preference untouched). Main broadcasts
  // buddy:status-changed so this row updates live, with an inline Show-now
  // recovery (show() clears the dismissed flag main-side).
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/buddy', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // Gates the KDE helper lookup below. The real OS platform, not the app-shell
  // 'electron'/'android'/'browser' axis in ../platform, because it must not fire
  // on Windows or macOS desktop builds.
  const platform = useCurrentPlatform();

  // The Linux/KDE helper (docs/archive/design/2026-09-04-linux-buddy-helper/ §4).
  // THREE facts, not two:
  //   needed    — this app cannot move its own windows here (native Wayland only)
  //   supported — a helper could work on this desktop at all (KDE 6 on Wayland)
  //   installed — the helper script is loaded in the compositor right now
  // null until we've asked; on Windows and macOS we never ask, and none of this
  // renders. Reading `supported` WITHOUT `needed` is the mistake this comment
  // exists to prevent: on Linux X11 the desktop reports supported:false (KWin is
  // not Wayland) while the buddy works perfectly, so a gate on `supported` alone
  // would tell those users their buddy is "not yet supported" and take it away.
  const [helper, setHelper] = useState<BuddyHelperStatus | null>(null);
  const [consent, setConsent] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  // The undo half (decide-uninstall#D-1). Separate flags from the install ones:
  // the two actions live in different states of the popup and must never share a
  // spinner or an error line.
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Why the buddy would not appear, in the desktop's own words (design §5). The
  // main process is what refuses — the settings switch is not the only thing
  // that turns the buddy on — so this holds ITS reason rather than a guess made
  // here. Cleared on the next attempt.
  const [showError, setShowError] = useState<string | null>(null);

  // Re-asked every time the popup opens, not once at launch (B5 review, F2).
  // `supported` is not a stable fact: a DBus timeout during a busy boot comes
  // back as "not supported", and asking once would then read "Not yet supported
  // on this desktop" with a dead switch for the rest of the session, on a
  // desktop the helper fully supports. The row is mounted for the whole session,
  // so "once" really did mean "once, at app launch". One DBus call per open.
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
        // WHY re-read the preference on every broadcast (B5 review, F1): this
        // row is mounted for the whole session and seeded its switch ONCE, from
        // localStorage, during the first render — before three other things can
        // turn the buddy off. A refused show() on the launch path writes the
        // preference from App.tsx; and main puts the buddy away by itself if the KDE script
        // stops running mid-session. None of them could reach this switch.
        //
        // The user-visible cost was the headline flow of the whole feature:
        // update, buddy correctly gone, open Settings — and the row says "On —
        // floating on your desktop" with the switch on. The first click reads as
        // "turn off" and does nothing visible; only the second offers the
        // helper. A switch that says on while nothing is on screen is a switch
        // that lies, which is the standard the refusal path already meets.
        syncEnabledToPreference();
      },
    );
    return () => { alive = false; off?.(); };
  }, []);

  // The "Pin buddy above other windows (KDE only)" switch was removed on
  // 2026-09-04 (review B-2). It existed because raising the window was the only
  // thing the app could do on Wayland; the helper now pins the buddy itself, and
  // without the helper the buddy cannot be switched on at all — so the control
  // had nothing left to control. Its backend (`buddy.setKeepAbove`, the
  // `buddy:overlay-keep-above` channel and kwin-keep-above.ts) were deleted with the
  // never-reachable one-window buddy overlay on 2026-09-16. The helper script
  // sets keepAbove on the buddy window itself.

  // WHY a generation counter (B5 review, F7): switching on now AWAITS main,
  // which itself awaits a DBus round trip before creating the window. Two quick
  // clicks — on, then off — let the hide land first, after which the pending
  // show() resolves and puts the buddy on screen with the switch reading Off.
  // A stale resolution is ignored rather than allowed to overwrite the newer
  // intent.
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
    // WHY switching on is no longer fire-and-forget (design §5): the app itself
    // can refuse to put the buddy on screen — on a Wayland desktop with no
    // helper it would appear stuck in one spot and refuse to be dragged, which
    // is the whole bug this feature removes. If it refuses, the switch must not
    // be left sitting in the "on" position: a switch that says on while nothing
    // is on screen is a switch that lies.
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
      // The desktop's OWN sentence, shown as it was written. Never replaced with
      // a guess here (docs/error-message-standards.md).
      if (refusal.reason) setShowError(refusal.reason);
    }
  }, []);

  const toggle = useCallback(() => {
    const next = !enabled;
    // WHY switching ON is intercepted: on a Linux desktop where the app cannot
    // move its own windows, the buddy cannot be dragged unless a small helper
    // sits in the user's KDE settings, and adding that changes their desktop.
    // Deck Q-1 — ask at the moment the buddy is turned on, never during
    // first-run and never silently.
    //
    // Gated on `needed`, NOT on "this is Linux" and not on `supported`: a KDE
    // user on X11, or on Wayland whose windows are really XWayland ones, moves
    // his own buddy perfectly well today and must never be stopped by a consent
    // card for something he does not need.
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
        // Keep `needed`/`supported` from the answer we already have instead of
        // re-asserting them: this path is only reachable when both were true,
        // and rebuilding the whole status here is how the third fact would get
        // silently dropped the next time one is added.
        setHelper((h) => ({ ...(h ?? { needed: true, supported: true }), installed: true }));
        setConsent(false);
        await applyEnabled(true);
        return;
      }
    } catch { /* falls through to the same honest message */ }
    // Fix 2026-09-04 (design §11): the button used to stay on "Adding…" forever
    // when the install failed — `installing` was only ever set true, so the only
    // way back was to close and reopen the popup. Clear it before showing the
    // error so "Add helper" is clickable again for a retry.
    setInstalling(false);
    // Non-committal on purpose (docs/error-message-standards.md): we know the
    // install did not succeed, we do not know why, so we do not guess a cause.
    setInstallError("Couldn't add the helper to your KDE settings.");
  }, [applyEnabled]);

  // R10, amended by decide-uninstall#D-1: removal is the user's to run, from this
  // popup, on any Linux. The old consent card promised the helper went away when
  // YouCoded was uninstalled, which is false — the AppImage build has no uninstall
  // step at all — so this control is what makes the new sentence true.
  //
  // On success the buddy is switched OFF as well: no helper, no buddy (R4). Doing
  // it here rather than leaving the buddy running keeps the popup honest, since
  // the moment the script leaves KWin the buddy can no longer be moved.
  //
  // …but ONLY where the helper is what makes the buddy movable. This button also
  // appears in the state where no helper is needed at all — the user added one on
  // Wayland and has since logged into X11 — and there the buddy moves by itself.
  // Switching it off there would take away something that was working, for no
  // reason the user could trace back to the button they pressed.
  const removeHelper = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      const r = await window.claude.buddy?.removeHelper?.();
      if (r?.ok) {
        // `needed` and `supported` are preserved, not re-asserted. This control
        // is reachable in a state where NO helper is needed here at all — the
        // user added it on Wayland and is now logged into X11 — and hardcoding
        // `needed: true` there would flip a working buddy into the consent flow
        // the moment they removed a helper they were not using.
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
    // Routed through applyEnabled so a refusal is handled the same way here as
    // it is at the switch: show() clears the dismissed flag main-side, but it
    // can also come back "no" (design §5), and the row must not go on claiming
    // the buddy is on when the desktop just declined to put it there.
    void applyEnabled(true);
  }, [applyEnabled]);

  // ── Design §4's three-state table, resolved once and read everywhere below ──
  //
  // THE ONE THAT MATTERS MOST is that all of this stays false when no helper is
  // needed. Windows, macOS, Linux/X11 and Linux-Wayland-through-XWayland all
  // report needed:false, and there this popup must look exactly as it looked
  // before the helper existed — no consent card, no disabled row, no mention of
  // a helper at all. The earlier version of this file keyed off `supported`
  // alone, which is false on X11 for the unrelated reason that KWin is not
  // running Wayland, and would have greeted every KDE X11 user with "Not yet
  // supported on this desktop" and a dead switch — taking away a buddy that
  // works today.
  //
  // The one exception is Remove helper, which follows `installed` on its own:
  // someone can add the helper on Wayland and then log into X11, and R10
  // promises they can take it out again from these settings whenever they like.
  const helperUnsupported = !!helper?.needed && !helper.supported;
  const canRemoveHelper = !!helper?.installed;

  // On a Linux desktop the helper cannot run on, the buddy is genuinely
  // unavailable rather than off — deck Q-2R. Saying "Off" there would invite
  // the user to switch on something that cannot work.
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
        // The failure line is cleared on the way IN, so a warning from an earlier
        // attempt is never the first thing in a freshly-opened popup. This row is
        // always mounted (only the dialog closes), so the state would otherwise
        // survive indefinitely.
        onClick={() => { setRemoveError(null); setShowError(null); setOpen(true); }}
      />

      {/* maxHeight="none" preserves this one's existing behavior — it was the only
          popup of the seven with no height ceiling, and it has no scroll container,
          so inheriting the shell's 80vh default would silently CLIP the popup's
          taller states instead of letting it grow. (Written for the Linux
          keep-above row, which review B-2 deleted; the consent card and the
          Remove helper action are what make this popup tall now.) */}
      <Dialog screen="settings/buddy"
        open={open}
        onClose={() => setOpen(false)}
        title="Buddy floater"
        size="prompt"
        scrollBody={false}
      >
            {/* K2: this popup was the worst offender in the app — it used TWO
                different description placements within itself (one <p> below the
                row, one <p> inside the left column). Both are left-column
                descriptions now, and the border-t between them goes: the rows
                are carded, so the rule was drawing a line between two things
                that were already separated. */}
            {/* Deck Q-1: the one-time ask lives HERE — at the moment the buddy is
                switched on. Not in first-run setup, and never silently, because
                saying yes writes a file into the user's own KDE settings. */}
            {consent ? (
              <div className="px-4 py-4 space-y-3">
                <div className="text-sm font-medium text-fg">Let the buddy be moved?</div>
                <div className="text-xs text-fg-dim leading-relaxed">
                  On Linux, apps aren&rsquo;t allowed to move their own windows. YouCoded can add a
                  small helper to your KDE settings that moves it on the buddy&rsquo;s behalf.
                  Without this helper, the buddy floater cannot be enabled.
                  <br /><br />
                  {/* Replaced 2026-09-04 (decide-uninstall#D-1, design §6). The old
                      sentence ended "and it is removed when you uninstall YouCoded",
                      which is not true for most Linux users: the AppImage build has
                      no uninstall step, and on deb/rpm/pacman the cleanup would run
                      as root against a per-user KDE config. Destin picked the honest
                      wording plus the Remove helper control below. Verbatim — do not
                      reword without another deck. */}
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
              {/* No label: a small popup with a single card needs none (Destin, 2026-09-28, amending NB-3). */}
              {/* Deck Q-2R: on a Linux desktop the helper cannot run on, this is
                  not a switch the user should be invited to flip — the buddy
                  cannot be positioned there at all. Row goes read-only and says
                  so, instead of offering an action that would do nothing. */}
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

              {/* The switch bounced back because the app refused to put the buddy
                  on screen (design §5). The sentence is the desktop's own — this
                  file does not write one, and does not guess a cause. */}
              {showError && <Callout tone="warning">{showError}</Callout>}

              {/* R10 (amended by decide-uninstall#D-1): the undo for "Add helper".
                  It renders ONLY when the helper is actually in the user's KDE
                  settings, so the single-row popup Destin signed off (R6) is still
                  exactly what a new Linux user sees — this second control cannot
                  appear until they have added the helper themselves. It is also
                  never shown on Windows or macOS, where there is no helper.

                  Gated on `installed` ALONE, not on `needed` (design §4, second
                  row). Someone can add the helper on Wayland and then log into
                  X11: the script is still sitting in their KDE settings, and if
                  this button vanished with the rest of the helper UI, hand-editing
                  a KDE config file would be the only way to get it back out. */}
              {canRemoveHelper && (
                <>
                  {removeError && <Callout tone="warning">{removeError}</Callout>}
                  {/* WHY a full-width outlined button (nothing-bare-2#N2-7; guide: a follow-up
                      action under a group is never bare text; a lone button is full width; "KDE": say which helper, N3-3). */}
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

// ─── Tier selector popup ───────────────────────────────────────────────────

// WHY there is no "Package tier" row any more (Destin, 2026-12-07): the old Android app installed extra programs per
// tier; since the 2026-10-14 rebuild neither phone could act on the choice (both answered "Core" and installed
// nothing), so the row let people pick something that silently did nothing. Removed on both phones.

// ─── Android Settings ───────────────────────────────────────────────────────

interface PairedDevice {
  name: string;
  host: string;
  port: number;
  password: string;
}

export function ConnectToDesktopButton() {
  const [open, setOpen] = useState(false);
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [connectedDeviceName, setConnectedDeviceName] = useState('');
  const [connecting, setConnecting] = useState(false);
  // A connect or disconnect that failed, with what Try again runs.
  const [connectError, setConnectError] = useState<{ message: string; retry: () => void } | null>(null);
  // A saved computer that could not be saved or removed, with the action to try again.
  // WHY: while paired, Save and Remove really ask the phone's own runtime now, and that can
  // fail or time out; before, the failure went nowhere and the row just stayed.
  const [deviceError, setDeviceError] = useState<{ message: string; retry: () => void } | null>(null);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [formName, setFormName] = useState('Desktop');
  const [formHost, setFormHost] = useState('');
  const [formPort, setFormPort] = useState('9900');
  const [formPassword, setFormPassword] = useState('');
  // WHY three answers (Destin, 2026-11-10): the warning used to ask the backend, which cannot see the phone's Tailscale and
  // always said "not connected" — so it showed with Tailscale on and could not be allowed to block anything. The phone app
  // now answers itself: true, false, or null when it cannot tell (then no warning and nothing blocked).
  const [tailscaleOn, setTailscaleOn] = useState<boolean | null>(null);
  // "Try anyway": the check could be wrong on an unusual phone, and a wrong "off" must never lock anyone out.
  const [tailscaleOverride, setTailscaleOverride] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const claude = (window as any).claude;
  // photo-only build: only mounted inside AndroidSettings (`?platform=android`);
  // its default (not-connected, no form) view — a static Scan QR / Enter
  // Manually choice, no live pairing handshake needed to show it correctly.
  useScreenOpen('settings/android/connect-desktop', () => { setOpen(true); setShowConnectForm(false); });

  // Track connection mode
  useEffect(() => {
    // WHY: the unsubscribe used to be returned from the .then callback, which React ignores, so listeners leaked.
    // Keep it and call it on unmount (and skip subscribing if we unmounted before the import finished).
    let live = true;
    let unsub: (() => void) | undefined;
    import('../platform').then(({ isRemoteMode, onConnectionModeChange }) => {
      if (!live) return;
      setRemoteConnected(isRemoteMode());
      unsub = onConnectionModeChange((mode) => {
        setRemoteConnected(mode === 'remote');
      });
    });
    return () => { live = false; unsub?.(); };
  }, []);

  // Load paired devices on mount
  useEffect(() => {
    claude.android?.getPairedDevices?.()
      .then((devices: any) => setPairedDevices(devices?.devices || devices || []))
      .catch(() => {});
  }, []);

  // Check Tailscale status when popup opens
  useEffect(() => {
    if (!open) return;
    setConnectError(null);
    setTailscaleOverride(false); setTailscaleOn(null); // WHY null first (final review): a reopen must not flash the last opening's answer
    let live = true;
    const check = () => {
      Promise.resolve(claude.android?.tailscaleStatus?.())
        .then((status: any) => { if (live) setTailscaleOn(typeof status?.on === 'boolean' ? status.on : null); })
        .catch(() => { if (live) setTailscaleOn(null); });
    };
    check();
    // Coming back from the Tailscale app (the warning's own button sends the person there) re-checks, so the warning
    // clears without closing and reopening this screen.
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [open]);
  // Off, and not overridden. Never while a computer is connected: that connection is the proof Tailscale works.
  const tailscaleBlocks = tailscaleOn === false && !tailscaleOverride && !remoteConnected;

  const doConnect = useCallback(async (device: PairedDevice) => {
    setConnecting(true);
    setConnectError(null);
    try {
      const { connectToHost } = await import('../remote-shim');
      await connectToHost(device.host, device.port, device.password);
      setConnectedDeviceName(device.name);
      setOpen(false);
    } catch (err: any) {
      setConnectError({ message: plainMessage(err, "Couldn't connect to this computer."), retry: () => { void doConnect(device); } });
    } finally {
      setConnecting(false);
    }
  }, []);

  const handleSaveDevice = useCallback(async () => {
    if (!formHost.trim()) return;
    const device: PairedDevice = {
      name: formName.trim() || 'Desktop',
      host: formHost.trim(),
      port: parseInt(formPort) || 9900,
      password: formPassword,
    };
    setDeviceError(null);
    try {
      await claude.android?.savePairedDevice?.(device);
    } catch (err: any) {
      // The runtime's own words (it did not answer / could not be reached) — no guessed cause.
      setDeviceError({ message: `Couldn't save ${device.name}: ${err?.message || 'the phone gave no reason.'}`, retry: () => { void handleSaveDevice(); } });
      return;
    }
    setPairedDevices(prev => [...prev.filter(d => d.host !== device.host || d.port !== device.port), device]);
    setShowConnectForm(false);
    setFormName('Desktop');
    setFormHost('');
    setFormPort('9900');
    setFormPassword('');
    await doConnect(device);
  }, [formName, formHost, formPort, formPassword, doConnect]);

  const handleRemoveDevice = useCallback(async (device: PairedDevice): Promise<void> => {
    setDeviceError(null);
    try {
      await claude.android?.removePairedDevice?.(device.host, device.port);
    } catch (err: any) {
      // The row stays: the computer is still saved on the phone, so saying otherwise would be false.
      setDeviceError({ message: `Couldn't remove ${device.name}: ${err?.message || 'the phone gave no reason.'}`, retry: () => { void handleRemoveDevice(device); } });
      return;
    }
    setPairedDevices(prev => prev.filter(d => d.host !== device.host || d.port !== device.port));
  }, []);

  const handleDisconnect = useCallback(async () => {
    setConnecting(true);
    setConnectError(null);
    try {
      const { disconnectFromHost } = await import('../remote-shim');
      await disconnectFromHost();
      setConnectedDeviceName('');
    } catch (err: any) {
      setConnectError({ message: plainMessage(err, 'Disconnect failed'), retry: () => { void handleDisconnect(); } });
    } finally {
      setConnecting(false);
    }
  }, []);

  const handleScanQr = useCallback(async () => {
    const result = await claude.android?.scanQr?.();
    if (result?.url) {
      try {
        const u = new URL(result.url);
        setFormHost(u.hostname);
        setFormPort(u.port || '9900');
        setShowConnectForm(true);
      } catch { /* invalid URL */ }
    }
  }, []);

  const subtitle = remoteConnected
    ? `Connected · ${connectedDeviceName || 'Desktop'}`
    : pairedDevices.length > 0
      ? `${pairedDevices.length} saved device${pairedDevices.length !== 1 ? 's' : ''}`
      : 'Not configured';

  return (
    <>
      <SettingRow
        icon={
          <div className="relative flex items-center justify-center">
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
            {remoteConnected && (
              <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-green-400 ring-1 ring-panel" />
            )}
          </div>
        }
        title="Connect to Desktop"
        // WHY no coloured description: the icon already carries a green dot when connected.
        description={subtitle}
        onClick={() => { setOpen(true); setShowConnectForm(false); }}
      />

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Connect to Desktop"
        size="panel"
        panelRef={popupRef}
        screen="settings/android/connect-desktop"
      >

              {/* Tailscale warning */}
              {tailscaleBlocks && (
                <Callout
                  tone="warning"
                  // WHY no warning triangle (final-review#ST-30, Destin: "remove the
                  // exclamation triangle thing in front of tailscale not connected"):
                  // the box's amber tint already says "warning", and it was the only
                  // notice in the app with a glyph of its own.
                  title="Turn on Tailscale to connect"
                  // WHY buttons, and the sections below hidden (Destin, 2026-11-10: "it still lets me click desktop to
                  // connect, despite the fact that it obviously won't work … probably too subtle given its significance").
                  actionsPlacement="below"
                  actions={
                    <>
                      <Button variant="ghost" size="sm" onClick={() => setTailscaleOverride(true)}>Try anyway</Button>
                      <Button size="sm" onClick={() => { void claude.android?.openTailscale?.(); }}>Open Tailscale</Button>
                    </>
                  }
                >
                  Tailscale is off on this phone. YouCoded reaches your computer only through Tailscale, on both devices.
                </Callout>
              )}

              {/* Connected banner */}
              {remoteConnected && (
                <div className="bg-green-400/10 border border-green-400/25 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                    {/* WHY plain text (guide: success lines lose their
                        colour — only the dot stays green): was a hand-rolled
                        text-green-400 sentence. */}
                    <span className="text-xs text-fg-2 font-medium">
                      Connected to {connectedDeviceName || 'Desktop'}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    onClick={handleDisconnect}
                    disabled={connecting}
                    className="w-full"
                  >
                    {connecting ? 'Disconnecting...' : 'Disconnect — Return to Local'}
                  </Button>
                </div>
              )}

              {connectError && (
                <ErrorState mode="recoverable" message={connectError.message} onRetry={connectError.retry} variant="inline" />
              )}

              {deviceError && (
                <ErrorState mode="recoverable" message={deviceError.message} onRetry={deviceError.retry} variant="inline" />
              )}

              {/* Saved devices and Add device hide while Tailscale is off (Destin, 2026-11-10: "kinda just clutter"); Try anyway brings them back. */}
              {!tailscaleBlocks && pairedDevices.length > 0 && (
                <section>
                  {/* WHY SectionLabel, sentence case (labels batch, guide: no
                      spaced capitals — decisions H-3/L-1…L-4). */}
                  <SectionLabel className="mb-2">Saved devices</SectionLabel>
                  <div className="space-y-2">
                    {pairedDevices.map(device => (
                      // K6. The row was already two controls in a flex box: a
                      // borderless <button> wrapping the name so the whole thing
                      // connects, plus a bare ✕. SettingRow expresses exactly
                      // that — onClick makes the row the hit target and stops the
                      // control's click from bubbling into it, so Remove no
                      // longer risks also firing Connect.
                      <SettingRow
                        key={`${device.host}:${device.port}`}
                        variant="item"
                        title={device.name}
                        description={`${device.host}:${device.port}`}
                        descriptionClassName="text-fg-muted font-mono"
                        onClick={() => doConnect(device)}
                        disabled={connecting || remoteConnected}
                        control={
                          <Button variant="ghost" size="sm" onClick={() => handleRemoveDevice(device)}>
                            Remove
                          </Button>
                        }
                      />
                    ))}
                  </div>
                </section>
              )}

              {connecting && !remoteConnected && (
                <div className="text-center py-2">
                  <span className="text-xs text-fg-dim">Connecting...</span>
                </div>
              )}

              {/* Add new device */}
              {!tailscaleBlocks && !remoteConnected && !connecting && (
                <section>
                  {/* WHY "Add device": sentence case like every other label (Destin, 2026-09-29), and the same words in its aria-label, titles and hints. */}
                  {pairedDevices.length > 0 && (
                    <SectionLabel className="mb-2">Add device</SectionLabel>
                  )}
                  {/* WHY the add-device buttons and their how-to line share one card (final-review
                      #ST-21/#PR-7, the one popup rule): the buttons sat bare on the popup and the
                      line floated loose at its foot (guide: text that describes a card lives in it).
                      The line now shows only while there is something to add. */}
                  {!showConnectForm ? (
                    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                      <p className="text-2xs text-fg-muted">
                        Connect to the YouCoded desktop app on your computer. Set up remote access in the desktop app's settings first.
                      </p>
                      {/* Both only had an active: state, so on desktop nothing
                          happened on hover at all. */}
                      <Button onClick={handleScanQr} className="w-full">
                        Scan QR code
                      </Button>
                      <Button variant="secondary" onClick={() => setShowConnectForm(true)} className="w-full">
                        Enter manually
                      </Button>
                    </div>
                  ) : (
                    // The shared first-level card (it was the same look hand-typed, outline missing).
                    <div className={`${CARD_LEVEL_1} space-y-3 p-3`}>
                      {/* All four fields were the same bg-well / rounded-sm /
                          focus:border-fg-muted recipe; they're the shared FIELD surface
                          now (change 20). The Cancel + Save row below stays outside as a
                          form footer — it sits under the whole form, not beside one
                          field, so it is NOT an InputGroup. */}
                      <div>
                        {/* WHY: field captions drop the spaced-caps eyebrow +
                            sentence case (labels batch). */}
                        <label className="text-xs font-medium text-fg-muted block mb-1">Device name</label>
                        <TextInput
                          size="sm"
                          value={formName}
                          onChange={e => setFormName(e.target.value)}
                          placeholder="My desktop"
                          // WHY: matches the visible label's new sentence
                          // case (labels batch) — this field has no other
                          // established Title-Case reference elsewhere.
                          aria-label="Device name"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Host / IP</label>
                        <TextInput
                          size="sm"
                          value={formHost}
                          onChange={e => setFormHost(e.target.value)}
                          placeholder="100.x.x.x"
                          aria-label="Host / IP"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Port</label>
                        <TextInput
                          size="sm"
                          value={formPort}
                          onChange={e => setFormPort(e.target.value)}
                          placeholder="9900"
                          aria-label="Port"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Password</label>
                        <TextInput
                          size="sm"
                          type="password"
                          value={formPassword}
                          onChange={e => setFormPassword(e.target.value)}
                          placeholder="Remote access password"
                          aria-label="Remote access password"
                          className="w-full"
                        />
                      </div>
                      <div className="flex gap-2">
                        {/* Collapses the add-device form rather than closing the
                            panel, so it isn't a redundant text cancel. */}
                        <Button variant="secondary" onClick={() => setShowConnectForm(false)}>
                          Cancel
                        </Button>
                        <Button onClick={handleSaveDevice} disabled={!formHost.trim()} className="flex-1">
                          Save &amp; Connect
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              )}

      </Dialog>
    </>
  );
}

function AndroidSettings({ open, onSendInput, onRunCommand, onOpenThemeMarketplace, onPublishTheme, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled }: { open: boolean; onClose: () => void; onSendInput: (text: string) => void; onRunCommand?: (command: string) => void; onOpenThemeMarketplace?: () => void; onPublishTheme?: (slug: string) => void; syncAutoOpen?: boolean; onSyncAutoOpenHandled?: () => void; providersAutoOpen?: boolean; onProvidersAutoOpenHandled?: () => void }) {
  // Read at startup and refreshed quietly on each open, so opening never flashes "Loading..." (android-settings-data.ts).
  const { loading, aboutInfo, defaults, setDefaults } = useAndroidSettingsData(open);
  const [showAbout, setShowAbout] = useState(false);
  const [showDonateConfirm, setShowDonateConfirm] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  // WHY the context object doubles as the open flag: two states that must agree
  // (is it open / what is it about) drift; one cannot.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  const [showContribute, setShowContribute] = useState(false);

  const claude = (window as any).claude;

  // Card #134 r4: see useDefaultsSaver.
  const handleDefaultsChange = useDefaultsSaver(defaults, setDefaults, (updates) => claude.defaults?.set?.(updates));

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-fg-muted text-sm">
        Loading...
      </div>
    );
  }

  return (
    <>
      <div className="flex-1 px-4 pt-2 pb-4 space-y-2">{/* WHY pt-2: header-line gap = the 8px between rows (Destin, surface-levels#SL-13) */}

        {/* Account leads the stack — your identity is the first thing settings should show (Destin, 2026-07-08) */}
        <AccountSection />

        {/* Assistant settings sits right under Account (Destin, 2026-09-08) — the
            same row as desktop, with the pages the phone can serve today —
            General. (Originally added here as Q-6b, 2026-09-05.) */}
        {/* WHY autoOpen here too (iPhone sweep F-8): the phone's settings ignored the "go to provider settings" request, so an error card's
            Open settings / Paste a new key landed on the top of Settings and the person had to find the key themselves. */}
        <AssistantSettingsRow platform="android" defaults={defaults} onDefaultsChange={handleDefaultsChange} autoOpen={providersAutoOpen} autoOpenPage="cloud" onAutoOpenHandled={onProvidersAutoOpenHandled} />

        <ThemeButton onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} />

        {/* No <BuddyButton /> on Android — the floater relies on an Electron always-on-top window that Android doesn't support yet */}

        <PerformanceButton />

        {/* WHY hidden where `cloudSync` is false (the iPhone, card #352; Destin 2026-12-12 "we can hide github for
            now"): GitHub sync and Drive backup both need a program iOS cannot start, so every choice inside was a dead
            end. Android keeps it. Bringing it back is card #352. */}
        {getCapabilities().cloudSync && <SyncSection autoOpen={syncAutoOpen} onAutoOpenHandled={onSyncAutoOpenHandled} />}

        <ConnectToDesktopButton />

        {/* Help & feedback — the tour, tips, the community, bug reports, the
            version (first-run guide design 2026-09-10 §1.6). Sits above
            Development on purpose: a new user's help is this row; Development
            stays for contributors. */}
        <div data-guide-anchor="help">
        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.2 9.2 a2.8 2.8 0 1 1 4 2.6 c-.9 .5 -1.2 1 -1.2 2" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          }
          title="Help & feedback"
          // No tour or tips on a phone (guide-state.ts guideOffHere), so the line does not offer them.
          description="Feedback, contributing"
          onClick={() => setShowHelp(true)}
          // data-guide-anchor (on the wrapper below): the tour's last stop
          // presses this row to open the page it talks about. SettingRow
          // forwards no data attributes, hence the wrapper.
        />
        </div>
        <HelpPopup
          open={showHelp}
          onClose={() => setShowHelp(false)}
          onOpenBug={() => { setShowHelp(false); setReportContext({}); }}
          onOpenContribute={() => { setShowHelp(false); setShowContribute(true); }}
        />
        <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
        <ContributePopup open={showContribute} onClose={() => setShowContribute(false)} />

        {/* Keyboard shortcuts intentionally omitted on Android — no physical keyboard. */}

        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 000-7.78z" />
            </svg>
          }
          title="Donate"
          description="Support YouCoded development"
          onClick={() => setShowDonateConfirm(true)}
        />

        <DonateConfirm open={showDonateConfirm} onClose={() => setShowDonateConfirm(false)} />

        {aboutInfo && (
          <>
            <SettingRow
              icon={
                <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="16" x2="12" y2="12" />
                  <line x1="12" y1="8" x2="12.01" y2="8" />
                </svg>
              }
              title="About"
              description={formatVersionLine({ version: aboutInfo.version, build: aboutInfo.build })}
              onClick={() => setShowAbout(true)}
            />
            <AboutPopup
              open={showAbout}
              onClose={() => setShowAbout(false)}
              platform="android"
              version={aboutInfo.version}
              build={aboutInfo.build}
            />
          </>
        )}
      </div>
    </>
  );
}

// ─── Desktop Settings (existing, unchanged) ─────────────────────────────────

function DesktopSettings({ open, onSendInput, onRunCommand, hasActiveSession, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, specialistsAutoOpen, onSpecialistsAutoOpenHandled, onShowMeAround }: {
  open: boolean;
  onClose: () => void;
  onSendInput: (text: string) => void;
  onRunCommand?: (command: string) => void;
  hasActiveSession: boolean;
  // Task 10: threaded to SpecialistsButton → SpecialistsSection.
  activeSessionCwd?: string;
  onOpenThemeMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  // Opens Claude Code's preferences popup (/config). Consumed by the Model
  // Providers popup's Claude Code section. Desktop-only.
  onOpenClaudePreferences?: () => void;
  syncAutoOpen?: boolean;
  onSyncAutoOpenHandled?: () => void;
  // Deep-link the Model Providers popup open (provider-error bubble jump).
  providersAutoOpen?: boolean;
  onProvidersAutoOpenHandled?: () => void;
  specialistsAutoOpen?: boolean;
  onSpecialistsAutoOpenHandled?: () => void;
  // Help & feedback → Show me around (see Props above).
  onShowMeAround?: () => void;
}) {
  const { defaults, setDefaults } = useEditableSessionDefaults(open);
  const [showDonateConfirm, setShowDonateConfirm] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  // WHY the context object doubles as the open flag: two states that must agree
  // (is it open / what is it about) drift; one cannot.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  const [showContribute, setShowContribute] = useState(false);
  // Photo-only build: `shoot` opens these by name (shoot-mode.tsx). The two
  // development sub-screens open the way their menu rows do — the menu closes
  // and the popup takes its place.
  useScreenOpen('settings/help', () => setShowHelp(true));
  // `?reportFrom=error` (practice app only) opens it the way an error's Report bug does.
  useScreenOpen('settings/development/bug-report', () => setReportContext(workbenchReportContext() ?? {}));
  useScreenOpen('settings/development/contribute', () => setShowContribute(true));
  useScreenOpen('settings/shortcuts', () => setShowShortcuts(true));
  useScreenOpen('settings/donate', () => setShowDonateConfirm(true));
  useScreenOpen('settings/about', () => setShowAbout(true));

  const handleDefaultsChange = useDefaultsSaver(defaults, setDefaults, (updates) => (window as any).claude.defaults?.set?.(updates));

  return (
    <>
      <div className="flex-1 px-4 pt-2 pb-4 space-y-2">{/* WHY pt-2: header-line gap = the 8px between rows (Destin, surface-levels#SL-13) */}

        {/* Account leads the stack — your identity is the first thing settings should show (Destin, 2026-07-08).
            GitHub (and future providers) live INSIDE it on the Connected
            accounts page — a sibling GitHub row read as a second, contradictory
            sign-in (Destin feedback, 2026-07-22). */}
        <AccountSection />

        {/* Assistant settings sits right under Account (Destin, 2026-09-08) — ONE
            row where Model Providers, Defaults, Permissions and Specialists were
            four. The deep link that used to open Model Providers now opens this
            panel on its first provider page. Provider pages self-gate on
            native.supported, so over remote access the panel still shows
            General, Permissions and Specialists — the three that never had the
            gate. */}
        <AssistantSettingsRow
          defaults={defaults}
          onDefaultsChange={handleDefaultsChange}
          cwd={activeSessionCwd}
          onOpenClaudePreferences={onOpenClaudePreferences}
          autoOpen={providersAutoOpen || specialistsAutoOpen}
          autoOpenPage={specialistsAutoOpen ? 'specialists' : 'cloud'}
          onAutoOpenHandled={specialistsAutoOpen ? onSpecialistsAutoOpenHandled : onProvidersAutoOpenHandled}
        />

        {/* The Browser's settings are a page of Assistant settings (Destin, 2026-10-15). */}
        <ThemeButton onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} />

        {/* WHY hidden wherever the buddy cannot exist: the floater is a separate always-on-top computer window. Asks the
            screen's own `buddy` ability (shared/capabilities.ts) instead of guessing from the device kind, so a laptop
            on remote access no longer shows a row that cannot act (2026-11-10 tidy). */}
        {getCapabilities().buddy && <BuddyButton />}

        <SoundButton />

        <PerformanceButton />

        <SyncSection autoOpen={syncAutoOpen} onAutoOpenHandled={onSyncAutoOpenHandled} />

        <RemoteAccessSettings open={open} onReportIssue={(c) => setReportContext(c ?? {})} />

        {/* Help & feedback — the tour, tips, the community, bug reports, the
            version (first-run guide design 2026-09-10 §1.6). Sits above
            Development on purpose: a new user's help is this row; Development
            stays for contributors. */}
        <div data-guide-anchor="help">
        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.2 9.2 a2.8 2.8 0 1 1 4 2.6 c-.9 .5 -1.2 1 -1.2 2" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          }
          title="Help & feedback"
          description="Tour, tips, feedback, contributing"
          onClick={() => setShowHelp(true)}
          // data-guide-anchor (on the wrapper below): the tour's last stop
          // presses this row to open the page it talks about. SettingRow
          // forwards no data attributes, hence the wrapper.
        />
        </div>
        <HelpPopup
          open={showHelp}
          onClose={() => setShowHelp(false)}
          onShowMeAround={onShowMeAround}
          onOpenBug={() => { setShowHelp(false); setReportContext({}); }}
          onOpenContribute={() => { setShowHelp(false); setShowContribute(true); }}
        />
        <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
        <ContributePopup open={showContribute} onClose={() => setShowContribute(false)} />

        {/* WHY hidden on touch screens (phone browser): no physical keyboard, so a hotkey list is noise. Android's own
            settings already omit it; this keeps both phones consistent. */}
        {!prefersTouchInput() && (<>
        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="4" width="20" height="16" rx="2" />
              <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M8 16h8" />
            </svg>
          }
          title="Keyboard shortcuts"
          description="View all hotkeys"
          onClick={() => setShowShortcuts(true)}
        />
        <ShortcutsPopup open={showShortcuts} onClose={() => setShowShortcuts(false)} />
        </>)}

        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 000-7.78z" />
            </svg>
          }
          title="Donate"
          description="Support YouCoded development"
          onClick={() => setShowDonateConfirm(true)}
        />

        <DonateConfirm open={showDonateConfirm} onClose={() => setShowDonateConfirm(false)} />

        {/* About — popup on click, styled like other settings popups */}
        <SettingRow
          icon={
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="16" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12.01" y2="8" />
            </svg>
          }
          title="About"
          description={formatVersionLine({ version: desktopVersion, channel: desktopChannel })}
          onClick={() => setShowAbout(true)}
        />
        <AboutPopup
          open={showAbout}
          onClose={() => setShowAbout(false)}
          platform="desktop"
          version={desktopVersion}
          channel={desktopChannel}
        />
      </div>
    </>
  );
}


// WHY (2026-10-05): the shell re-renders on every session switch and used to rebuild this whole
// tree each time while closed. See memo-while-closed.ts.
export default memoWhileClosed(SettingsPanel);
