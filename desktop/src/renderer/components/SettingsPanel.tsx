declare const __APP_VERSION__: string;
// Baked in by Vite from YOUCODED_BUILD_CHANNEL. '' for release builds, 'BETA'
// for desktop-test-build.yml artifacts. See src/shared/version-line.ts.
declare const __BUILD_CHANNEL__: string;
import './SettingsDrawer.css';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { lastUsedText } from './remote/last-used';
import { DEVICE_EXPIRY_DAYS } from '../../shared/remote-close-codes';
import { createPortal } from 'react-dom';
import type { RemoteAccessView, RemoteAccessAction, RemoteAccessPreview } from './remote/preview-types';
import { QRCodeSVG } from 'qrcode.react';
import { isAndroid, getCapabilities, useCurrentPlatform } from '../platform';
import { prefersTouchInput } from '../utils/touch-input';
import ThemeScreen from './ThemeScreen';
import SyncSection from './SyncPanel';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import { useTheme } from '../state/theme-context';
import { useScrollFade } from '../hooks/useScrollFade';
import { Scrim } from './overlays/Overlay';
import { useEscClose } from '../hooks/use-esc-close';
import { PhonePlaceFoot } from './header/phone-place-nav';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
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
import { HideWhenDevicesOn, MeshRowGate } from './mesh/mesh-gate';
import { BuddyStyleRow, readBuddyStyle, saveBuddyStyle, trayPlaceName } from './BuddyStyleRow';
import { Button, CARD_LEVEL_1, CloseButton, Slider, TextInput, InputGroup, LoadingState, RadioGroup, SegmentedTabs, Dialog, SettingRow, RowStatus, Callout, StatusStrip, ErrorState, FieldError, SectionLabel, FieldRow } from './ui';
import { plainMessage, isUnsupportedHere } from '../utils/ipc-error';
import { announceFailed } from '../utils/announce';
import { useRemoteSaves, usePasswordFailed } from '../hooks/useRemoteSaves';
import { useDefaultsSaver } from '../hooks/useDefaultsSaver';
import { useGuideReset } from './guide/guide-events';

// Both are Vite `define` substitutions, so they're constants at module scope.
// The typeof guard covers paths where the define isn't applied (unit tests).
const desktopVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';
const desktopChannel = typeof __BUILD_CHANNEL__ !== 'undefined' ? __BUILD_CHANNEL__ : '';

// Plain-language explainer for the Remote access popup. Shown when the user
// taps the (i) icon in the popup header — see RemoteButton's `showInfo` state.
const REMOTE_ACCESS_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "Remote access lets you use YouCoded from any phone, tablet, or other computer — even when you're across the world. Your main computer keeps doing all the actual work; the other device just shows you what's happening and lets you type.",
  sections: [
    {
      heading: 'What is Tailscale?',
      paragraphs: [
        "Tailscale is a free, secure tunnel that connects your devices like they're on the same WiFi, even when they're far apart. We use it because it's much safer than opening your computer to the open internet.",
        'You install it once on your main computer (that\'s what the "Set up remote access" button does), then sign in with Google or GitHub. After that, you can scan a QR code on your phone to connect.',
      ],
    },
    {
      heading: 'What the settings do',
      bullets: [
        { term: 'Enabled', text: 'Turns the remote server on or off. When off, no other device can connect to this computer.' },
        { term: 'Password', text: "A short word or phrase you'll type on your phone or tablet to prove it's really you. Required by default." },
        { term: 'Keep awake', text: "Stops your computer from going to sleep so it stays ready to respond. Set to a few hours during a session, or 'Off' to let it sleep normally." },
      ],
    },
    {
      heading: 'Common issues',
      bullets: [
        { term: '"Tailscale not installed"', text: 'Click "Set up remote access" and follow the prompts. It downloads about 50MB and asks you to sign in through a browser.' },
        { term: '"Switched off" or "Not signed in"', text: 'Tailscale is installed but not running. The Remote access panel has a button that fixes whichever one it is.' },
        { term: "Phone can't connect", text: 'Make sure Tailscale is also installed on your phone and signed in to the same account. Both devices need it running at the same time.' },
        { term: "QR code won't scan", text: 'Tap "Copy link" instead, send the link to your phone (text it to yourself), and open it in your phone\'s browser.' },
        { term: 'Forgot the password', text: 'Just type a new one into the password box and hit "Set". The old one is replaced — there\'s nothing to recover.' },
        { term: 'Connected device should be removed', text: 'Use the Disconnect button next to a device under "Connected devices". They\'ll need the password again to reconnect.' },
      ],
    },
  ],
};

interface RemoteConfig {
  enabled: boolean;
  port: number;
  hasPassword: boolean;
  keepAwakeHours: number;
  clientCount: number;
  // True when the current password is shorter than the 8-char minimum (a
  // password set before the rule, or by hand-editing the config file). Drives a
  // gentle note; never forces a change. 2026-09-10 security review, #5.
  weakPassword?: boolean;
}

// The minimum length for a new remote-access password. Mirrors
// MIN_REMOTE_PASSWORD_LENGTH in main/remote-config.ts (renderer can't import
// from main). 2026-09-10 security review, #5.
const MIN_REMOTE_PASSWORD_LENGTH = 8;

// generateRemotePassphrase() was deleted with the Generate button it served
// (Destin, fix batch 1 B1-5: "the generate button should just be removed").

const KEEP_AWAKE_OPTIONS = [
  { label: 'Off', value: 0 },
  { label: '1h', value: 1 },
  { label: '4h', value: 4 },
  { label: '8h', value: 8 },
  { label: '24h', value: 24 },
];

export interface TailscaleInfo {
  installed: boolean;
  connected: boolean;
  /**
   * WHICH prerequisite is missing, from Tailscale's own backend state. Optional because
   * the Android bridge answers this channel too and can only see whether the app is
   * installed. Absent means "we do not know" — never a reason to guess one.
   */
  state?: 'not-installed' | 'signed-out' | 'stopped' | 'running' | 'unknown';
  ip: string | null;
  hostname: string | null;
  url: string | null;
}

/**
 * The end-of-setup check (contract row R1). It reports what the host itself says — the
 * listener's own state — never what the settings were set to. It also cannot say the
 * other device works, because no other device has been contacted.
 */
export interface SetupCheck {
  listening: boolean;
  /** The address a device would open, when there is one. */
  address: string | null;
  /** Why it is not listening, in the words the server or the OS used. Never invented. */
  reason: string | null;
}

/**
 * A row in the device list. Contract R7/R11: a device that has paired stays here, named,
 * marked Online or Offline, until it is unpaired. The old shape was a live CONNECTION —
 * an address and how long ago it connected — so a device that closed its browser vanished
 * and could never be unpaired.
 */
/** What the listener is actually doing, straight from the server. */
interface RemoteStatus {
  state: 'listening' | 'stopped' | 'failed';
  reason?: string;
  port: number;
}

interface RemoteDeviceRow {
  id: string;
  name: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number;
  /** Signed out after DEVICE_EXPIRY_DAYS unused: shown as a quiet row until the owner removes it (card #216). */
  expired?: boolean;
}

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

function timeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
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
          phone ? `w-full phone-page-shell ${open ? 'translate-x-0' : 'translate-x-full'}` : `w-80 max-sm:w-full ${open ? 'translate-x-0' : '-translate-x-full'}`
        }`}
        style={{ WebkitAppRegion: 'no-drag', willChange: 'transform' } as React.CSSProperties}
        onTransitionEnd={(e) => {
          if (e.propertyName === 'transform') setAnimating(false);
        }}
      >
        <div
          className="settings-drawer flex flex-col h-full border-r border-edge-dim"
          data-animating={animating ? 'true' : undefined}
        >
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
            <CloseButton
              onClick={onClose}
              label={phone ? 'Back to chat' : 'Close settings'}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            />
          </div>
          <ScreenMark name="settings" />

          {/* data-tab-push: the page the phone's tab bar pushes up under the head as it rises (PhoneTabBar). A wrapper, so
              its fade does not replace the list's own scroll fade. */}
          <div data-tab-push className="flex-1 min-h-0 flex flex-col">
          <div ref={outerScrollRef} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none settings-drawer-scroll flex-1">
            {isAndroid() ? (
              <AndroidSettings open={open} onClose={onClose} onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenThemeMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} syncAutoOpen={syncAutoOpen} onSyncAutoOpenHandled={onSyncAutoOpenHandled} />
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
function SoundCategorySection({ category, label, description, dotColor }: {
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
          {/* Custom sound controls */}
          <div className="flex items-center gap-2 mt-2">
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
          </div>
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
  const popupRef = useRef<HTMLDivElement>(null);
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

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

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
        panelRef={popupRef}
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
  const popupRef = useRef<HTMLDivElement>(null);

  const { canvas, panel, inset, accent } = activeTheme.tokens;

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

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
        panelRef={popupRef}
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
  const popupRef = useRef<HTMLDivElement>(null);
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
        // turn the buddy off. The one-shot "hidden after the update" migration
        // writes the preference from App.tsx; so does a refused show() on the
        // launch path; and main puts the buddy away by itself if the KDE script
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

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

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
        panelRef={popupRef}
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

// ─── Remote settings popup button ─────────────────────────────────────────

/**
 * The mock secure-setup stages, drawn with the banner's OWN vocabulary — a status strip for
 * a state, a warning callout for something to read first, an ErrorState for a failure.
 * WHY no bespoke panel: round-2 review rejected one for not looking like the app.
 */
function renderPreviewSetup(view: RemoteAccessView, act: (action: RemoteAccessAction) => void) {
  if (view.stage === 'checking') {
    return <StatusStrip tone="busy" detail="Keep YouCoded open">Checking this computer&apos;s connection…</StatusStrip>;
  }
  if (view.stage === 'checked') {
    // Straight through to the real one — see the note on RemoteAccessView.check.
    return renderSetupProgress('checked', '', view.check ?? null, () => act({ type: 'check' }), () => act({ type: 'report' }), () => {}, () => {});
  }
  if (view.stage === 'conflict') {
    return (
      <ErrorState
        mode="recoverable"
        message="Tailscale is already using this address for another service. Nothing was replaced. Check that service before trying again."
        onRetry={() => act({ type: 'check' })}
        variant="inline"
      />
    );
  }
  if (view.stage === 'error') {
    return (
      <ErrorState
        mode="general"
        title="Unable to check the connection."
        explainer="We don't know why yet. Diagnose sends the log to Claude to find out."
        onReportBug={() => act({ type: 'report' })}
        onDiagnose={() => act({ type: 'diagnose' })}
      />
    );
  }
  if (view.stage === 'disabled') {
    return (
      <StatusStrip tone="idle" action={<Button size="sm" onClick={() => act({ type: 'check' })}>Turn on</Button>}>
        Remote access is off.
      </StatusStrip>
    );
  }
  if (view.prerequisite === 'not-installed') {
    return (
      <StatusStrip tone="idle" action={<Button size="sm" onClick={() => act({ type: 'prerequisite' })}>Install Tailscale</Button>}>
        Not set up yet.
      </StatusStrip>
    );
  }
  if (view.prerequisite === 'sign-in-required') {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={() => act({ type: 'prerequisite' })}>Sign in</Button>}>
        Tailscale is installed, but you&apos;re not signed in yet.
      </StatusStrip>
    );
  }
  return (
    <StatusStrip tone="idle" action={<Button size="sm" onClick={() => act({ type: 'consent' })}>Set up</Button>}>
      Not set up yet.
    </StatusStrip>
  );
}

/**
 * The server's reason, said in words. WHY not just show what came back: a beta tester
 * reading `listen EADDRINUSE: address already in use 100.82.14.7:9900` had no idea what
 * was wrong or what to do, and the error standard asks for detail that is accurate AND
 * specific — not for the raw text of whichever layer spoke last.
 *
 * Only codes we actually recognise are translated, and the original is kept after the
 * explanation. Anything unrecognised is passed through untouched rather than described
 * with a guess. File-local on purpose: an unused export fails knip's ratchet.
 */
function plainReason(reason: string): string {
  if (/EADDRINUSE/.test(reason)) {
    return `Another program on this computer is already using that address, so remote access could not start. Close it and try again. (${reason})`;
  }
  if (/EACCES/.test(reason)) {
    return `This computer would not let YouCoded use that address. (${reason})`;
  }
  if (/EADDRNOTAVAIL/.test(reason)) {
    return `That address is not on this computer any more — Tailscale may have changed it. Try again. (${reason})`;
  }
  return reason;
}

export type SetupStatus = 'idle' | 'confirm' | 'installing' | 'authenticating' | 'checking' | 'checked' | 'error';

/**
 * The prerequisite the host can actually observe, one status line and one button each
 * (contract row R5). WHY it is driven by `tailscale.state` and not by `connected` alone:
 * "signed out" and "switched off" need different next steps, and the panel used to send
 * everyone to the same place — or, when the state was simply unknown, tell them to go
 * open an app that may not be the problem.
 *
 * Exported for `SettingsPanel.test.tsx`: these two are the whole of what the user
 * reads during setup, and reaching them through the full Settings tree would test the
 * tree instead of the copy.
 */
export function renderPrerequisite(
  tailscale: TailscaleInfo | null,
  hasPassword: boolean,
  onRunSetup: () => void,
  onConnect: () => void,
) {
  const notSetUp = (
    <StatusStrip tone="idle" action={<Button size="sm" onClick={onRunSetup}>Set up</Button>}>
      Not set up yet.
    </StatusStrip>
  );
  if (!tailscale?.installed) return notSetUp;
  if (tailscale.state === 'signed-out') {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Sign in</Button>}>
        Tailscale is installed, but you&apos;re not signed in yet.
      </StatusStrip>
    );
  }
  if (tailscale.state === 'stopped') {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Turn on</Button>}>
        Tailscale is installed, but it&apos;s switched off.
      </StatusStrip>
    );
  }
  if (!tailscale.connected) {
    // The honest fallback: installed, not connected, and Tailscale did not say why.
    // The old copy asserted the VPN was off and told the user to go turn it on.
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Connect</Button>}>
        Tailscale is installed, but it isn&apos;t connected.
      </StatusStrip>
    );
  }
  if (!hasPassword) {
    // Connected, but nothing can pair without a password — the field is directly below.
    return <StatusStrip tone="warn">Set a password below to finish enabling remote access.</StatusStrip>;
  }
  if (!tailscale.url) {
    // Installed, connected, password set — and still no address. Tailscale's status gave no
    // IP and the fallback lookup failed too. This used to fall off the end of the function
    // to "Not set up yet." with a Set up button, which walks a fully configured machine back
    // into the installer. What is actually missing is the address, so that is what it says.
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Try again</Button>}>
        Tailscale is connected, but it hasn&apos;t given this computer an address yet.
      </StatusStrip>
    );
  }
  return notSetUp;
}

/**
 * Setup in motion, and the check that ends it. WHY the last step is a check and not a
 * success message: the old flow said "Tailscale is connected" the moment the auth command
 * returned, which is a claim about a setting rather than about the server. It now asks the
 * host what its listener is doing and repeats that answer, and it says plainly that no
 * other device has been tried — because none has.
 */
export function renderSetupProgress(
  setupStatus: SetupStatus,
  setupError: string,
  setupCheck: SetupCheck | null,
  onRunSetup: () => void,
  onReportIssue: () => void,
  onCancelSetup: () => void,
  onConfirmSetup: () => void,
) {
  if (setupStatus === 'confirm') {
    return (
      <div className="space-y-2">
        <p className="text-3xs text-fg-2 text-center">This will download and install Tailscale (~50MB) for secure remote access.</p>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancelSetup} className="flex-1">Cancel</Button>
          <Button onClick={onConfirmSetup} className="flex-1">Install</Button>
        </div>
      </div>
    );
  }
  if (setupStatus === 'installing') {
    // K5. Every branch below was its own shape: centred green text, centred muted
    // text, a bare button with no message at all. The WORDS were mostly fine —
    // seven of eleven carry over verbatim. It was eleven shapes.
    return <StatusStrip tone="busy" detail="This may take a few minutes">Installing Tailscale…</StatusStrip>;
  }
  if (setupStatus === 'authenticating') {
    return <StatusStrip tone="busy" detail="Check your browser to sign in to Tailscale">Waiting for Tailscale sign-in…</StatusStrip>;
  }
  if (setupStatus === 'checking') {
    return <StatusStrip tone="busy" detail="A few seconds. Leave YouCoded open.">Checking this computer&apos;s connection…</StatusStrip>;
  }
  if (setupStatus === 'checked' && setupCheck) {
    if (setupCheck.listening) {
      return (
        <StatusStrip tone="ok" detail="No device has connected yet — pair one below to try it.">
          {setupCheck.address ? `This computer is listening at ${setupCheck.address}.` : 'This computer is listening.'}
        </StatusStrip>
      );
    }
    return setupCheck.reason ? (
      <ErrorState mode="recoverable" message={plainReason(setupCheck.reason)} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Remote access isn't listening yet."
        explainer="We don't know why yet. Diagnose sends the log to Claude to find out."
        onReportBug={onReportIssue}
        onDiagnose={onReportIssue}
      />
    );
  }
  if (setupStatus === 'error') {
    // `{setupError || 'Setup failed'}` replaced a missing reason with a hardcoded
    // guess and left the user two words and no next step — the exact pattern
    // docs/error-message-standards.md forbids. When we HAVE the real reason we show
    // it with Retry; when we do not, we say so without inventing a cause and hand
    // over the two actions the standard mandates.
    return setupError ? (
      <ErrorState mode="recoverable" message={plainReason(setupError)} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Unable to set up remote access."
        explainer="The installer didn't say why. Diagnose sends the log to Claude to find out."
        onReportBug={onReportIssue}
        onDiagnose={onReportIssue}
      />
    );
  }
  return null;
}

interface RemoteButtonProps {
  mockView?: RemoteAccessView;
  mockAction?: (action: RemoteAccessAction) => void;
  config: RemoteConfig | null;
  tailscale: TailscaleInfo | null;
  clients: RemoteDeviceRow[];
  loading: boolean;
  hasActiveSession: boolean;
  newPassword: string;
  passwordStatus: 'idle' | 'saving' | 'saved' | 'too-short';
  copied: boolean;
  showSetupQR: boolean;
  showAddDevice: boolean;
  onSetNewPassword: (v: string) => void;
  onSetPassword: () => void;
  onToggleEnabled: () => void;
  /** Why the server refused to start, shown under the Enabled toggle. */
  enableError: string;
  onSetKeepAwake: (hours: number) => void;
  saveNotices?: { enabled?: React.ReactNode; keepAwake?: React.ReactNode; password?: React.ReactNode };
  onRunSetup: () => void;
  onConfirmSetup: () => void;
  onCancelSetup: () => void;
  setupStatus: SetupStatus;
  setupError: string;
  /** The result of the end-of-setup check, once it has run. */
  setupCheck: SetupCheck | null;
  onUnpairDevice: (deviceId: string) => void;
  status: RemoteStatus | null;
  onCopyLink: () => void;
  onSetShowSetupQR: (v: boolean) => void;
  onSetShowAddDevice: (v: boolean) => void;
  /**
   * Opens the app's existing bug-report surface (BugReportPopup, which wraps
   * dev:summarize-issue + dev:submit-issue). Both actions on a general
   * ErrorState land here: "Report bug" files it, "Diagnose with the assistant" is the
   * same popup's summarize path, which collects the logs. One destination, no
   * invented flow.
   */
  onReportIssue: (context?: ReportContext) => void;
}

function RemoteButton(props: RemoteButtonProps) {
  // WHY the controls stay and are disabled rather than hidden: host administration is
  // refused over the remote socket, so leaving them live means a phone taps them and gets
  // an error every time; hiding them contradicts contract row R4, which promises Enabled,
  // Password and Keep awake stay exactly where they are. Disabled, with the reason, is the
  // only option that is both true and keeps the panel recognisable.
  const [hostOnly, setHostOnly] = useState(false);
  useEffect(() => {
    let live = true;
    let unsub: (() => void) | undefined;
    void import('../platform').then(({ isRemoteMode, onConnectionModeChange }) => {
      if (!live) return;
      setHostOnly(isRemoteMode());
      // WHY: keep the unsubscribe and call it on unmount, or the listener stays in the module-level list forever.
      unsub = onConnectionModeChange(mode => { if (live) setHostOnly(mode === 'remote'); });
    });
    return () => { live = false; unsub?.(); };
  }, []);
  let {
  config, tailscale, clients, loading,
  newPassword, passwordStatus, copied, showSetupQR, showAddDevice,
  onSetNewPassword, onSetPassword, onToggleEnabled, enableError,
  onSetKeepAwake, saveNotices, onRunSetup, onConfirmSetup, onCancelSetup, setupStatus, setupError, setupCheck, onUnpairDevice, status, onCopyLink,
  onSetShowSetupQR, onSetShowAddDevice, onReportIssue,
  } = props;
  const [open, setOpen] = useState(!!props.mockView);
  useScreenOpen('settings/remote', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  const [mockPassword, setMockPassword] = useState('');
  const [mockSaved, setMockSaved] = useState(false);
  const [mockAwake, setMockAwake] = useState(4); // WHY 4: matches the Before capture's fixture, so the deck shows only the changes under review
  const [mockAdd, setMockAdd] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  // showInfo flips the popup body to the plain-language explainer view.
  // Reset to false whenever the popup re-opens so users always start on the
  // main settings, not whichever screen they last viewed.
  const [showInfo, setShowInfo] = useState(false);
  // Browser encryption gets its OWN screen inside this dialog rather than sitting inline
  // (Destin, round 4: "this whole browser protection menu should be hidden behind a second
  // level popup"). The main panel stays short; the explanation gets the room it needs.
  const [showEncryption, setShowEncryption] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // WHY: Dialog owns one scroll region and keeps its position across a view swap, so a
  // sub-screen opened from the bottom of a long panel started scrolled past its own first
  // sentence. Navigating within a dialog should start at the top, like opening a page.
  useEffect(() => {
    const region = popupRef.current?.querySelector('.dialog-scroll');
    if (region) region.scrollTop = 0;
  }, [showEncryption, showInfo]);
  // No scroll ref here any more — Dialog owns the scroll region and its edge
  // fades for both views.

  // WHY Add device scrolls itself into view: it is appended at the BOTTOM of a panel
  // taller than the dialog, so on a normal window pressing it changed nothing you could
  // see. A tester pressed it, saw no result, and only found the QR code by scrolling.
  const addDeviceRef = useRef<HTMLElement>(null);
  const [justOpenedAddDevice, setJustOpenedAddDevice] = useState(false);
  useEffect(() => {
    if (!justOpenedAddDevice) return;
    // Feature-checked, not assumed: jsdom has no scrollIntoView, and neither did some of
    // the Android WebView builds this same bundle runs in.
    addDeviceRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    setJustOpenedAddDevice(false);
  }, [justOpenedAddDevice]);

  useEffect(() => {
    if (!open) setShowInfo(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  // WHY this explicit MOCK_ONLY gate: reviewed mockups must not replace real host settings before the contract/backend exists.
  const previewApi = (window.claude?.remote as unknown as { preview?: () => RemoteAccessPreview } | undefined)?.preview;
  const servicePreview = typeof previewApi === 'function' ? previewApi() : undefined;
  const preview = props.mockView && props.mockAction ? { act: props.mockAction } : servicePreview;
  const storedView = React.useSyncExternalStore(
    servicePreview?.subscribe ?? (() => () => {}), servicePreview?.getView ?? (() => null),
  );
  const previewView = props.mockView ?? storedView;
  // WHY reuse the original body: mock review must retain familiar controls, while every write stays local.
  if (previewView && preview) {
    loading = false;
    // WHY these are derived rather than hardcoded: a beta tester read three controls that
    // disagreed with each other — "Not set up yet." above "Status: Connected", an Enabled
    // switch already on for a machine with no Tailscale, an IP shown while signed out, a
    // "Change password..." placeholder before any password existed, and devices marked
    // Online under "Remote access is off." Every one was the MOCK contradicting itself,
    // not the panel, and a mockup that lies is worse than no mockup: it is what the review
    // decks are cut from.
    const ready = previewView.prerequisite === 'ready' || !previewView.prerequisite;
    const working = previewView.stage === 'ready'
      || (previewView.stage === 'checked' && !!previewView.check?.listening);
    config = {
      enabled: previewView.stage !== 'disabled' && previewView.stage !== 'setup' && ready,
      hasPassword: ready,
      port: 9900, keepAwakeHours: mockAwake,
      clientCount: previewView.stage === 'disabled' ? 0 : previewView.devices.length,
    };
    tailscale = {
      installed: previewView.prerequisite !== 'not-installed',
      connected: ready,
      state: previewView.prerequisite === 'not-installed' ? 'not-installed'
        : previewView.prerequisite === 'sign-in-required' ? 'signed-out'
          : 'running',
      // No address until the network is actually up, and ONE address throughout: the mock
      // used to answer a bare IP here and a different tailnet hostname in Add device, with
      // nothing saying they were the same machine.
      ip: ready ? '100.82.14.7' : null,
      hostname: ready ? 'home-laptop' : null,
      url: working ? previewView.address : null,
    };
    newPassword = mockPassword; passwordStatus = mockSaved ? 'saved' : 'idle';
    onSetNewPassword = value => { setMockPassword(value); setMockSaved(false); };
    onSetPassword = () => { if (mockPassword.trim()) { setMockSaved(true); setMockPassword(''); } };
    onSetKeepAwake = setMockAwake;
    onToggleEnabled = () => preview.act({ type: previewView.stage === 'disabled' ? 'check' : 'disable' });
    showAddDevice = mockAdd && working; onSetShowAddDevice = setMockAdd;
    onRunSetup = () => preview.act({ type: 'prerequisite' });
    onCopyLink = () => { void navigator.clipboard.writeText(previewView.address); };
    enableError = '';
  }
  const deviceRows: RemoteDeviceRow[] = previewView
    ? previewView.devices.map(d => ({
        id: d.id, name: d.name,
        // Nothing is Online while the listener is off — that combination is not a state
        // the real host can produce, and it read as "off, but still connected".
        online: d.online && previewView.stage !== 'disabled',
        createdAt: 0, lastSeenAt: d.lastSeenAt ?? 0,
        expired: d.expired,
      }))
    : clients;
  const unpair = (deviceId: string) => {
    if (previewView && preview) preview.act({ type: 'revoke', deviceId });
    else onUnpairDevice(deviceId);
  };
  const hasClients = deviceRows.length > 0;
  // WHY this reads `status` and not `config.enabled`: the indicator used to go green
  // because the switch was on, so a server whose port never bound still reported Connected
  // and the reason was only in a log nobody sees.
  const listening = status?.state === 'listening';
  const isFullyConnected = previewView
    ? previewView.stage === 'ready' || (previewView.stage === 'checked' && !!previewView.check?.listening)
    : listening && tailscale?.installed && tailscale?.connected;
  const statusText = loading
    ? 'Loading...'
    : status?.state === 'failed'
      ? 'Not running'
      : !config?.enabled || status?.state === 'stopped'
        ? 'Disabled'
        : isFullyConnected
          ? hasClients
            ? `Connected · ${deviceRows.filter(d => d.online).length} online`
            : 'Connected'
          : tailscale?.installed
            ? 'Tailscale not connected'
            : 'Enabled · No Tailscale';

  // Tailscale is the transport under a fully-connected session — the old UI
  // showed a separate "Tailscale" tag next to the title whenever installed;
  // folding it into the subtitle only when it adds information (fully
  // connected) avoids a redundant "Tailscale not connected · Tailscale".
  const previewLabels = { setup: 'Set up secure access', consent: 'Ready to connect', checking: 'Checking connection…', checked: 'Setup checked', ready: 'Ready to connect', conflict: 'Address in use', error: 'Check failed', disabled: 'Remote access is off' };
  // WHY `checked` cannot be one label: it is the state that carries an ANSWER, and the
  // answer can be no. A single "Setup checked" meant the settings list read as finished
  // while the panel inside showed the failure — the row is where a problem gets noticed.
  const previewSubtitle = previewView?.stage === 'checked'
    ? (previewView.check?.listening ? 'Connected' : 'Not running')
    : previewView ? previewLabels[previewView.stage] : '';
  const subtitle = previewView ? previewSubtitle : isFullyConnected ? `${statusText} · Tailscale` : statusText;

  return (
    <>
      <SettingRow
        // WHY: the icon slot holds the same 16px outline icon as every other
        // settings row (a phone with signal waves — "reach this computer from
        // your phone"); the status dot moved down next to the status line it
        // describes (Destin, 2026-09-16).
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="5" width="10" height="16" rx="2" />
            <line x1="8.5" y1="17.5" x2="9.5" y2="17.5" />
            <path d="M17 7.5a3.5 3.5 0 0 1 0 5" />
            <path d="M19.5 5a7 7 0 0 1 0 10" />
          </svg>
        }
        title="Remote access"
        // Status dot — green when remote + Tailscale VPN fully active, gray otherwise
        description={
          <RowStatus dotClassName={isFullyConnected ? 'bg-green-400' : 'bg-fg-muted/40'}>
            {subtitle}
          </RowStatus>
        }
        onClick={() => setOpen(true)}
      />

      {/* D1, finished: BOTH views use the shell's header and scroll body now.
          The main view used to paint its own — an h2, a CloseButton, and a
          scroll-fade wrapper — which is the exact set of things D1
          exists to own, and the exact set two of SettingsPopup's seven callers
          got wrong. The body keeps the Dialog's own 16px group gap. */}
      <Dialog screen="settings/remote"
        open={open}
        onClose={() => setOpen(false)}
        title={showInfo ? 'About Remote access' : showEncryption ? 'Browser encryption' : 'Remote access'}
        onBack={showInfo ? () => setShowInfo(false) : showEncryption ? () => setShowEncryption(false) : undefined}
        // WHY: Workbench catch-all APIs can return a truthy Promise; only a rendered preview view replaces the legacy Info action.
        headerActions={showInfo || showEncryption ? undefined : <InfoIconButton onClick={() => setShowInfo(true)} />}
        size="panel"
        fill
        panelRef={popupRef}
      >
            {showEncryption && previewView && preview ? (
              // pb-9 clears the scroll region's 36px bottom fade. Without it this screen's
              // one primary action sat under the gradient, half-cut at 1440x900 and out of
              // sight in a short window — a tester clicked around it and never found it.
              <div className="space-y-4 text-sm pb-9">
                <p className="text-fg-2">
                  Your connection is already private either way — Tailscale encrypts everything
                  between your devices.
                </p>
                <div>
                  {/* WHY SectionLabel, not an h4 eyebrow (fix batch 1, 2026-09-24):
                      design guide small label — normal case, no letter-spacing;
                      also retires the app's one non-canonical h4-as-label. */}
                  <SectionLabel className="mb-2">What this adds</SectionLabel>
                  <p className="text-fg-2 text-xs">
                    A certificate, so your phone&apos;s browser can verify the connection. Browsers only
                    allow the microphone, copy buttons and the font picker on a connection they can
                    verify, so turning this on is what makes those work on a phone.
                  </p>
                </div>
                <Callout tone="warning" title={previewView.browserEncryption === 'on' ? 'Already done:' : 'This cannot be undone:'}>
                  {previewView.browserEncryption === 'on'
                    ? 'This computer\u2019s name is now on a public list of issued certificates. Turning this off does not remove it, and renaming the computer does not either. Only the name is public. Your conversations and files are not.'
                    : 'This computer\u2019s name is added to a public list of issued certificates. The list is permanent: turning this off later does not remove it, and renaming the computer does not either. Only the name is public. Your conversations and files are not.'}
                </Callout>
                <div>
                  <SectionLabel className="mb-2">You will also need</SectionLabel>
                  <p className="text-fg-2 text-xs">
                    To turn on certificates for your Tailscale account, on their website. YouCoded cannot
                    do that part for you.
                  </p>
                </div>
                <SettingRow
                  variant="item"
                  title="Browser encryption"
                  description={previewView.browserEncryption === 'on'
                    ? 'On — your phone can use the microphone, copy buttons and font picker.'
                    : 'Off'}
                  control={<Toggle
                    enabled={previewView.browserEncryption === 'on'}
                    onToggle={() => preview.act({ type: 'advanced' })}
                    label="Browser encryption"
                  />}
                />
                {previewView.stage === 'consent' && (
                  <Button onClick={() => preview.act({ type: 'check' })} className="w-full">
                    I understand — continue
                  </Button>
                )}
              </div>
            ) : showInfo ? (previewView ? <p className="text-xs text-fg-2">On your phone: install Tailscale and sign in to the same account. Then tap Add device here and scan the code. A paired phone can use the assistant, not just read conversations — so keep this computer awake while you are away from it.</p> : (
              <SettingsExplainer
                intro={REMOTE_ACCESS_EXPLAINER.intro}
                sections={REMOTE_ACCESS_EXPLAINER.sections}
              />
            )) : (
            <div className="space-y-4">
                {loading ? (
                  <LoadingState what="remote access" />
                ) : (
                  <>
                    {/* Setup banner — shown when no clients connected. WHY a
                        headed level-1 card (card-levels sweep, round 2 — this
                        replaces the fix-batch-2 "no outer box" provisional,
                        now decided): the intro text sat loose on the popup
                        background with the status strip below it and nothing
                        tying them together. One card, headed like "Server",
                        settles it — the status strip's own bg-inset already
                        reads as level-2 nested inside. */}
                    {(previewView ? previewView.stage !== 'ready' && previewView.stage !== 'consent' : !hasClients) && (
                      <section>
                        <SectionLabel className="mb-2">Status</SectionLabel>
                        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                        <p className="text-xs text-fg-2">
                          Remote access lets you use YouCoded from any device — phone, tablet, or another computer.
                        </p>

                        {/* WHY setup-in-motion is tested BEFORE the ready branch: the end-of-setup
                            check is the last thing the user sees, and the moment Tailscale comes up
                            the branch below it would take over and hide the answer. */}
                        {previewView && preview ? renderPreviewSetup(previewView, preview.act)
                          : setupStatus !== 'idle' ? renderSetupProgress(setupStatus, setupError, setupCheck, onRunSetup, onReportIssue, onCancelSetup, onConfirmSetup)
                          : tailscale?.installed && tailscale.url && config?.hasPassword ? (
                          showSetupQR ? (
                            <div className="mt-2">
                              {/* Remind users that Tailscale must be installed + running on the receiving device too */}
                              <Callout tone="warning" title="Before scanning:" className="mb-2">
                                Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running. The page won&apos;t load without it.
                              </Callout>
                              <p className="text-3xs text-fg-muted mb-2">Then scan to connect:</p>
                              <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto">
                                <QRCodeSVG value={tailscale.url} size={140} />
                              </div>
                              <p className="text-3xs text-fg-muted mt-2 text-center font-mono">{tailscale.url}</p>
                              <Button variant="secondary" size="sm" onClick={onCopyLink} className="w-full mt-2">
                                {copied ? 'Copied!' : 'Copy link'}
                              </Button>
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {/* Persistent reminder — visible whenever Tailscale is ready but no device has connected yet */}
                              <Callout tone="warning" title="Other device setup required:">
                                Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running before scanning. The page won&apos;t load without it.
                              </Callout>
                              {/* Was bg-blue-600 with NO text-color class, so the
                                  label inherited the theme fg — near-black on blue
                                  on Creme. Button primary carries text-on-accent. */}
                              <Button onClick={() => onSetShowSetupQR(true)} className="w-full">
                                Set up remote access
                              </Button>
                            </div>
                          )
                        ) : renderPrerequisite(tailscale, !!config?.hasPassword, onRunSetup, onConfirmSetup)}
                        </div>
                      </section>
                    )}

                    {/* Server settings */}
                    <section>
                      {/* WHY SectionLabel + space-y-2 (fix batch 1, 2026-09-24; 8px since popup-spacing#SP-5):
                          design guide small label (normal case) and Settings
                          spacing (6px between rows) — was a hand-typed uppercase
                          eyebrow (mb-3) over rows separated by py-2 wrappers. */}
                      <SectionLabel className="mb-2">Server</SectionLabel>

                      <div className="space-y-2">
                        {/* onClick keeps the whole-row hit target the <label> used
                            to give this; SettingRow stops the toggle's own click
                            from bubbling back into it. */}
                        <SettingRow
                          variant="item"
                          title="Enabled"
                          onClick={hostOnly ? undefined : onToggleEnabled}
                          control={<Toggle enabled={!!config?.enabled} onToggle={onToggleEnabled} disabled={hostOnly} label="Remote access server enabled" />}
                        />
                        {hostOnly && (
                          <p className="text-2xs text-fg-muted">Change these on the computer itself.</p>
                        )}
                        {/* The server is started from the toggle now, so it can fail
                            (port already bound, permission denied). Show the real
                            reason here — the toggle has already snapped back off. */}
                        {enableError && (
                          <FieldError as="p" size="2xs">{plainReason(enableError)}</FieldError>
                        )}
                        {saveNotices?.enabled}
                        {/* A bind failure was logged and nowhere else. Specific and accurate
                            when the OS gave us a reason; never a guess. */}
                        {!enableError && status?.state === 'failed' && (
                          <FieldError as="p" size="2xs">
                            {status.reason ? `Not running: ${plainReason(status.reason)}` : 'Not running.'}
                          </FieldError>
                        )}

                        {/* WHY FieldRow, hint above the control (fix batch 1,
                            2026-09-24 — design guide "Settings" → wide controls
                            go below the title+hint; decisions.md settings-screens
                            audit named this row's old shape — hint BELOW the
                            field — as the exact anti-pattern K2 retired
                            everywhere else. The Set button stays INSIDE the field
                            (rule: a text box with its own action). "Saved" and
                            Generate move to one row under the field instead of
                            beside the title and below-right of it. */}
                        <FieldRow title="Password" hint={`At least ${MIN_REMOTE_PASSWORD_LENGTH} characters.`}>
                          <InputGroup size="sm">
                            <InputGroup.Field
                              type="password"
                              placeholder={config?.hasPassword ? 'Change password...' : 'Set password...'}
                              value={newPassword}
                              onChange={(e) => onSetNewPassword(e.target.value)}
                              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && onSetPassword() /* not while an IME word is being confirmed (F39) */}
                              aria-label="Remote access password"
                              disabled={hostOnly}
                            />
                            {/* WHY a small FILLED button (fix batch 2, 2026-09-26 —
                                decisions.md "Button inside a text box", settings-
                                pieces#P-5): a text box's own action is a small filled
                                button inside the box at the right, like the message
                                box. It was an outlined button — Destin: "that 'set'
                                button doesn't match any existing style" (B1-5). */}
                            <Button
                              size="sm"
                              onClick={onSetPassword}
                              disabled={hostOnly || !newPassword.trim() || passwordStatus === 'saving'}
                            >
                              {passwordStatus === 'saved' ? '✓' : passwordStatus === 'saving' ? '...' : 'Set'}
                            </Button>
                          </InputGroup>
                          {/* Generate is GONE (Destin, fix batch 1 B1-5: "the generate
                              button should just be removed").
                              "Saved", not "Set": the button inside the field already
                              says Set. Grey, not green (fix batch 2): the guide keeps
                              status colours out of text. */}
                          {config?.hasPassword && (
                            <p className="text-3xs text-fg-muted">Saved</p>
                          )}
                          {/* Too-short is a real validation error, not the passive
                              hint above — FieldError, matching every other field. */}
                          {passwordStatus === 'too-short' && (
                            <FieldError as="p">Use at least {MIN_REMOTE_PASSWORD_LENGTH} characters.</FieldError>
                          )}
                          {saveNotices?.password}
                          {/* The disconnect warning (2026-09-10 security review, #5). */}
                          <p className="text-3xs text-fg-muted">
                            Changing the password disconnects every device; each reconnects with the new one.
                          </p>
                          {/* A warning is the tinted notice box, not amber text (fix
                              batch 2 — design guide "Status and notices"). Same words. */}
                          {config?.weakPassword && passwordStatus !== 'too-short' && (
                            <Callout tone="warning">
                              Your current password is short. Consider setting a longer one.
                            </Callout>
                          )}
                        </FieldRow>

                        {/* Keep awake — level-1 card: was a bare div sitting loose
                            between Password's card and the background ("sits loose").
                            variant="nested" matches every other nested track. */}
                        <div className={`${CARD_LEVEL_1} px-3 py-2`}>
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-xs text-fg-2">Keep awake</span>
                          </div>
                          <SegmentedTabs
                            variant="nested"
                            aria-label="Keep awake"
                            value={String(config?.keepAwakeHours ?? 0)}
                            onChange={(id) => onSetKeepAwake(Number(id))}
                            tabs={KEEP_AWAKE_OPTIONS.map((opt) => ({
                              id: String(opt.value),
                              label: opt.label,
                            }))}
                          />
                          {saveNotices?.keepAwake}
                        </div>
                      </div>
                    </section>

                    {/* Add device — requires Tailscale running, otherwise tailscale.url is null.
                        Was a soft-blue tinted outline (bg-blue-500/10 + text-blue-400) that matched
                        no variant. Destin's call (spec §11.8 A): plain `secondary`. Unlike the
                        orange billing button, nothing here is a warning — the blue was decorative,
                        not signal. */}
                    {(previewView || (tailscale?.installed && tailscale?.connected && tailscale?.url && config?.hasPassword)) && (
                      <Button
                        // WHY consent counts as ready: the default setup is complete and
                        // pairing works; the optional level is only being considered. And
                        // WHY a listening `checked` counts: that screen tells the user in
                        // so many words to pair a device below, and a tester clicked this
                        // button four times before accepting it was dead.
                        disabled={!!previewView && previewView.stage !== 'ready' && previewView.stage !== 'consent'
                          && !(previewView.stage === 'checked' && previewView.check?.listening)}
                        onClick={() => { onSetShowAddDevice(!showAddDevice); setJustOpenedAddDevice(!showAddDevice); }}
                        variant="secondary"
                        className="w-full py-2"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                        </svg>
                        Add device
                      </Button>
                    )}

                    {/* Remote Clients section */}
                    {hasClients && (
                      <section>
                        <SectionLabel className="mb-2">Devices</SectionLabel>

                        <div className="space-y-2">
                          {deviceRows.map(row => (
                            // K6: an item list is a K2 row with a status dot in the icon
                            // slot. One shape for the mockup and the real panel — a preview
                            // that renders differently is not evidence about the app.
                            <SettingRow
                              key={row.id}
                              variant="item"
                              icon={<span className={`w-2 h-2 rounded-full shrink-0 ${row.online ? 'bg-green-400' : 'bg-fg-faint'}`} />}
                              title={row.name}
                              // WHY (card #216): an expired phone is already signed out, so its row says so in
                              // plain words, sits muted, and offers only "Remove" (no confirm: nothing is lost).
                              className={row.expired ? 'opacity-60' : ''}
                              description={row.expired ? `Signed out after ${DEVICE_EXPIRY_DAYS} days unused`
                                : revoking === row.id
                                ? 'Unpair this device? It must pair again to reconnect.'
                                : hostOnly ? `${row.online ? 'Online' : 'Offline'} · unpair on the computer itself`
                                  : `${row.online ? 'Online' : 'Offline'}${lastUsedText(row.online, row.lastSeenAt)}`}
                              // WHY disabled rather than live on a phone: the host refuses this
                              // over the remote socket, exactly as it refuses the password. Left
                              // live, the row vanished from the list while the device kept full
                              // access — the refusal came back as an ordinary value and nothing
                              // read it. The refusal is a rejection now, and the button is not
                              // offered here at all.
                              control={row.expired
                                ? <Button variant="ghost" size="sm" disabled={hostOnly} aria-label={`Remove ${row.name}`} onClick={() => unpair(row.id)}>Remove</Button>
                                : revoking === row.id
                                ? <div className="flex gap-1">
                                    <Button variant="ghost" size="sm" onClick={() => setRevoking(null)}>Cancel</Button>
                                    <Button variant="danger-outline" size="sm" onClick={() => { unpair(row.id); setRevoking(null); }}>Confirm unpair</Button>
                                  </div>
                                : <Button variant="ghost" size="sm" disabled={hostOnly} aria-label={`Unpair ${row.name}`} onClick={() => setRevoking(row.id)}>Unpair</Button>}
                            />
                          ))}
                        </div>
                      </section>
                    )}

                    {/* Add device overlay — LEVEL-1 (card-levels sweep). */}
                    {showAddDevice && tailscale?.url && (
                      <section ref={addDeviceRef} className={`${CARD_LEVEL_1} p-3`}>
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="text-xs font-medium text-fg-2">Add device</h3>
                          {/* NOT a K6 action — this dismisses the whole
                              sub-panel, so it is a CloseButton, which already
                              carries a label and a focus ring. */}
                          <CloseButton onClick={() => onSetShowAddDevice(false)} label="Close add device" />
                        </div>
                        {/* Remind users that Tailscale must be installed + running on the receiving device too */}
                        <Callout tone="warning" title="Before scanning:" className="mb-2">
                          Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running. The page won&apos;t load without it.
                        </Callout>
                        <p className="text-3xs text-fg-muted mb-2">Then scan QR or copy link to connect:</p>
                        <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto">
                          <QRCodeSVG value={tailscale.url} size={140} />
                        </div>
                        <p className="text-3xs text-fg-muted mt-2 text-center font-mono">{tailscale.url}</p>
                        <Button variant="secondary" onClick={onCopyLink} className="w-full mt-2">
                          {copied ? 'Copied!' : 'Copy link'}
                        </Button>
                      </section>
                    )}

                    {/* The optional second level. It sits BELOW the working setup, as its own
                        eyebrow section, because the default is complete on its own — this is
                        an upgrade, not an unfinished step (Destin, 2026-09-10). */}
                    {previewView && preview && (previewView.stage === 'ready' || previewView.stage === 'consent') && (
                      <section>
                        <SectionLabel className="mb-2">Advanced</SectionLabel>
                        <SettingRow
                          variant="item"
                          title="Browser encryption"
                          description={previewView.browserEncryption === 'on' ? 'On' : 'Off'}
                          onClick={() => setShowEncryption(true)}
                        />
                      </section>
                    )}

                    {/* Tailscale section */}
                    <section>
                      <SectionLabel className="mb-2">Tailscale</SectionLabel>

                      {tailscale?.installed ? (
                        // space-y-2 (8px between neighbouring boxes, popup-spacing#SP-5) replaces the
                        // py-2 each bare row used to carry its own spacing with —
                        // the rows are carded now, so the gap belongs between
                        // them, not inside them.
                        <div className="space-y-2">
                          {/* Distinguish "installed and connected" from "installed but VPN off" —
                              previously detection conflated the two and forced the not-installed branch. */}
                          {/* K2 value rows. WHY RowStatus, not a coloured word (guide: status colour lives in the dot, never the word — matches Remote access above). */}
                          <SettingRow
                            variant="item"
                            title="Status"
                            value={
                              <RowStatus dotClassName={tailscale.connected ? 'bg-green-400' : 'bg-fg-muted/40'}>
                                {tailscale.connected
                                  ? `Connected${tailscale.hostname ? ` · ${tailscale.hostname}` : ''}`
                                  : tailscale.state === 'signed-out' ? 'Not signed in'
                                    : tailscale.state === 'stopped' ? 'Switched off'
                                      : 'Not connected'}
                              </RowStatus>
                            }
                          />
                          {/* WHY the address lives here and not only behind Add device: it
                              appeared during setup and then disappeared the moment setup
                              finished, so at the one point a user wants to type it into a
                              phone there was nowhere to look it up. An IP on its own is not
                              that address — the port is half of it — which is why this row
                              replaces the bare IP rather than sitting beside it. */}
                          <SettingRow
                            variant="item"
                            title="Address"
                            value={tailscale.url
                              ? <Tooltip text="Copy this address">
                                <button
                                    type="button"
                                    onClick={onCopyLink}
                                    className="font-mono text-3xs text-fg-2 hover:text-fg underline decoration-dotted underline-offset-2"
                                  >{copied ? 'Copied' : tailscale.url}</button>
                              </Tooltip>
                              : tailscale.ip ?? '—'}
                          />
                        </div>
                      ) : (
                        // Level-1 card (round 4): was a bare div, the one row
                        // under this heading with no card, unlike Status/Address.
                        <div className={`${CARD_LEVEL_1} p-3`}>
                          <p className="text-xs text-fg-muted mb-2">
                            Tailscale is not installed. It creates a secure private network so you can access YouCoded from anywhere.
                          </p>
                          {/* WHY hidden in the preview: the setup banner above already offers
                              Install, and two identical actions in one dialog is the duplicate
                              this review is meant to remove, not reproduce. */}
                          {/* WHY w-full (fix batch 1, 2026-09-24): the one action
                              alone on its own row — design guide "a lone action
                              is full width". */}
                          {!previewView && <Button
                            variant="secondary"
                            className="w-full"
                            onClick={onRunSetup}
                            disabled={setupStatus === 'installing' || setupStatus === 'authenticating'}
                          >
                            {setupStatus === 'installing' ? 'Installing...' : setupStatus === 'authenticating' ? 'Authenticating...' : 'Install Tailscale'}
                          </Button>}
                        </div>
                      )}
                    </section>
                  </>
                )}
            </div>
            )}
      </Dialog>
    </>
  );
}

// ─── Tier selector popup ───────────────────────────────────────────────────

/** Same dialog and body as Settings; the candidate provides no real settings callbacks. */
export function RemoteAccessMockPanel({ view, onAction }: { view: RemoteAccessView; onAction: (action: RemoteAccessAction) => void }) {
  const noop = () => {};
  return <RemoteButton mockView={view} mockAction={onAction} config={null} tailscale={null} clients={[]} loading={false} hasActiveSession={false} newPassword="" passwordStatus="idle" copied={false} showSetupQR={false} showAddDevice={false} onSetNewPassword={noop} onSetPassword={noop} onToggleEnabled={noop} enableError="" onSetKeepAwake={noop} onRunSetup={noop} onConfirmSetup={noop} onCancelSetup={noop} setupStatus="idle" setupError="" setupCheck={null} onUnpairDevice={noop} status={null} onCopyLink={noop} onSetShowSetupQR={noop} onSetShowAddDevice={noop} onReportIssue={noop} />;
}

// Descriptions list the actual packages each tier installs.
const TIER_OPTIONS = [
  { id: 'CORE', name: 'Core', desc: 'Everything needed for basic Claude Code functionality' },
  { id: 'DEVELOPER', name: 'Developer essentials', desc: 'fd, fzf, jq, bat, tmux, nano, micro' },
  { id: 'FULL_DEV', name: 'Full dev environment', desc: 'neovim, vim, make, cmake, sqlite' },
];

function TierSelector({ tier, onSetTier }: { tier: string; onSetTier: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // photo-only build: only mounted inside AndroidSettings (`?platform=android`).
  useScreenOpen('settings/android/tier', () => setOpen(true));

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const currentTier = TIER_OPTIONS.find(t => t.id === tier) || TIER_OPTIONS[0];

  return (
    <>
      {/* Current tier row — title is the static "Package tier" label, subtitle
          is the current tier's name (was reversed: the tier name used to be
          the title with no static label, the one anti-pattern this component
          shared with pre-redesign Appearance/Remote access/Buddy floater). */}
      <SettingRow
        icon={<span className="text-sm leading-none text-fg-dim">⬡</span>}
        title="Package tier"
        description={currentTier.name}
        onClick={() => setOpen(true)}
      />

      {/* Popup overlay — portaled to document.body so position:fixed centers
          against the viewport, not the SettingsPanel drawer. The drawer (and
          its glass ancestors) establishes a containing block for fixed children
          via transform/backdrop-filter, which is why an inline-rendered popup
          ends up centered inside the panel instead of the viewport. ThemeButton
          above uses the same portal pattern for the same reason. */}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Package tier"
        size="prompt"
        panelRef={popupRef}
        screen="settings/android/tier"
      >
              {/* WHY the shared radio rows (2026-09-28): the hand-drawn ● / ○ boxes, the
                  accent-tinted selected box and the 9px "Active" tag were a one-off look;
                  this is the same choice list Sound uses, and the filled radio already
                  says which one is active. */}
              <RadioGroup options={TIER_OPTIONS.map(t => t.id)} value={tier} onChange={(id) => { onSetTier(id); setOpen(false); }} aria-label="Package tier" className="space-y-2">
                {TIER_OPTIONS.map(t => (
                  <SettingRow key={t.id} variant="item" title={t.name} description={t.desc} selected={tier === t.id}
                    onSelect={() => { onSetTier(t.id); setOpen(false); }} radioTabIndex={tier === t.id ? 0 : -1} />
                ))}
              </RadioGroup>
      </Dialog>
    </>
  );
}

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
  // The failed connection AND the computer it was for, so its notice can try that one again.
  // WHY (small-fixes-1): the message used to be a red box with nothing to press — a dead end
  // (error-message-standards "Every error state offers an action"); deviceError below is the
  // same shape.
  const [connectError, setConnectError] = useState<{ message: string; device: PairedDevice } | null>(null);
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
      setConnectError({ message: plainMessage(err, "Couldn't connect to this computer."), device });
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
    try {
      const { disconnectFromHost } = await import('../remote-shim');
      await disconnectFromHost();
      setConnectedDeviceName('');
    } catch (err: any) {
      setConnectError(err?.message || 'Disconnect failed');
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

              {/* Error */}
              {connectError && (
                // The shared error box with Try again for the same computer (small-fixes-1),
                // as the saved-computer error just below.
                <ErrorState mode="recoverable" message={connectError.message} onRetry={() => void doConnect(connectError.device)} variant="inline" />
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

function AndroidSettings({ open, onSendInput, onRunCommand, onOpenThemeMarketplace, onPublishTheme, syncAutoOpen, onSyncAutoOpenHandled }: { open: boolean; onClose: () => void; onSendInput: (text: string) => void; onRunCommand?: (command: string) => void; onOpenThemeMarketplace?: () => void; onPublishTheme?: (slug: string) => void; syncAutoOpen?: boolean; onSyncAutoOpenHandled?: () => void }) {
  // Read at startup and refreshed quietly on each open, so opening never flashes "Loading..." (android-settings-data.ts).
  const { loading, tier, setTier, aboutInfo, defaults, setDefaults } = useAndroidSettingsData(open);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showDonateConfirm, setShowDonateConfirm] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  // WHY the context object doubles as the open flag: two states that must agree
  // (is it open / what is it about) drift; one cannot.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  const [showContribute, setShowContribute] = useState(false);

  const claude = (window as any).claude;

  // Sync remote connection state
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

  const handleSetTier = useCallback(async (newTier: string) => {
    // Card #134 r4: a real failure (rejected, false or { ok:false }) now says so in a toast; the old tier stays shown.
    try {
      const result = await claude.android?.setTier?.(newTier);
      if (result === false || (result && typeof result === 'object' && result.ok === false)) { announceFailed('change the plan tier', result?.error); return; }
      setTier(newTier);
      if (result?.restartRequired) {
        // The bridge handles restart prompt natively
      }
    } catch (e) { announceFailed('change the plan tier', e); }
  }, []);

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
        <AssistantSettingsRow platform="android" defaults={defaults} onDefaultsChange={handleDefaultsChange} />

        <ThemeButton onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} />

        {/* No <BuddyButton /> on Android — the floater relies on an Electron always-on-top window that Android doesn't support yet */}

        <PerformanceButton />

        <SyncSection autoOpen={syncAutoOpen} onAutoOpenHandled={onSyncAutoOpenHandled} />

        {/* Mesh Devices: renders nothing unless the Mesh switch is on (components/mesh/mesh-gate.tsx). */}
        <MeshRowGate />

        {/* Tier & directories are local-only — hide when connected to remote desktop */}
        {!remoteConnected && (
          <>
            <TierSelector tier={tier} onSetTier={handleSetTier} />
          </>
        )}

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
  const [config, setConfig] = useState<RemoteConfig | null>(null);
  const [tailscale, setTailscale] = useState<TailscaleInfo | null>(null);
  const [clients, setClients] = useState<RemoteDeviceRow[]>([]);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [passwordStatus, setPasswordStatus] = useState<'idle' | 'saving' | 'saved' | 'too-short'>('idle');
  // WHY a held timer (found by verify under load, waiting-notice T5): the 2 s "Saved" reset below was never cancelled, so a panel closed
  // inside those 2 s still ran it afterwards (and in a test, after the page was gone: "window is not defined").
  const passwordResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(passwordResetTimer.current), []);
  const [loading, setLoading] = useState(true);
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [showSetupQR, setShowSetupQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [defaults, setDefaults] = useState<AssistantDefaults>({ skipPermissions: false, model: 'sonnet', projectFolder: '' });
  const [setupStatus, setSetupStatus] = useState<SetupStatus>('idle');
  const [setupError, setSetupError] = useState('');
  const [setupCheck, setSetupCheck] = useState<SetupCheck | null>(null);
  // Populated when IPC.REMOTE_SET_CONFIG reports the server failed to bind.
  const [enableError, setEnableError] = useState('');
  const { toggleEnabled: handleToggleEnabled, setKeepAwake: handleSetKeepAwake, enabledNotice, keepAwakeNotice } = useRemoteSaves(open, config, setConfig, setEnableError);
  const [passwordFailed, setPasswordFailed] = usePasswordFailed(open);
  useEffect(() => { if (!open) setNewPassword(''); }, [open]); // a password typed (or refused) never lingers in memory after the panel closes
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

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setShowAddDevice(false);
    setShowSetupQR(false);
    // WHY the setup state resets on open: the check result now stays on screen instead of
    // clearing itself after three seconds, so the panel must not reopen tomorrow still
    // showing yesterday's answer.
    setSetupStatus('idle');
    setSetupError('');
    setSetupCheck(null);
    const claude = (window as any).claude;
    if (!claude?.remote) { setLoading(false); return; }
    // Fix: defer IPC calls until after the 300ms slide-in animation. detectTailscale
    // in particular blocks the main thread long enough to visibly stutter the panel.
    const _deferTimer = setTimeout(loadRemotePanel, 350);
    return () => clearTimeout(_deferTimer);
  }, [open]);

  // The panel's five reads. Its own function so a remote reconnect can repeat them while the
  // panel is open. WHY (2026-09-11 phone pass sweep): they ran once per open, so one read
  // lost during a phone's drop left the Remote access panel empty or wrong until it was
  // closed and reopened. The reconnect re-read leaves the setup steps where they are.
  function loadRemotePanel() {
    const claude = (window as any).claude;
    if (!claude?.remote) return;
    Promise.all([
      claude.remote.getConfig(),
      claude.remote.detectTailscale(),
      claude.remote.devices?.list?.() ?? [],
      claude.remote.getStatus?.() ?? null,
      claude.defaults?.get?.() ?? { skipPermissions: false, model: 'sonnet', projectFolder: '' },
    ]).then(([cfg, ts, cls, st, defs]: [RemoteConfig, TailscaleInfo, RemoteDeviceRow[], RemoteStatus | null, any]) => {
      setConfig(cfg);
      setTailscale(ts);
      setClients(cls);
      setRemoteStatus(st);
      setDefaults(defs);
      setLoading(false);
    }).catch(() => setLoading(false));
  }
  useOnRemoteReconnect(() => { if (open) loadRemotePanel(); });

  const handleSetPassword = useCallback(async () => {
    if (!newPassword.trim()) return;
    // Length rule (2026-09-10 security review, #5). Checked here for the message,
    // and enforced again in the main handler, which returns false if it's short.
    if (newPassword.length < MIN_REMOTE_PASSWORD_LENGTH) {
      setPasswordStatus('too-short');
      return;
    }
    setPasswordStatus('saving');
    setPasswordFailed(false);
    try {
      const ok = await (window as any).claude.remote.setPassword(newPassword);
      if (ok === false) { setPasswordStatus('too-short'); return; }
      // A new password disconnects every paired device (the server invalidates
      // tokens). Reflect that: not weak, and no clients until they reconnect.
      setConfig(prev => prev ? { ...prev, hasPassword: true, weakPassword: false } : prev);
      setNewPassword('');
      setPasswordStatus('saved');
      clearTimeout(passwordResetTimer.current);
      passwordResetTimer.current = setTimeout(() => setPasswordStatus('idle'), 2000);
    } catch (e) {
      console.warn('[remote] setting the password failed:', e);
      setPasswordStatus('idle');
      // An "unsupported here" rejection is not a failure (owner rule: no false error warnings), same as the other notices.
      if (!isUnsupportedHere(e)) setPasswordFailed(true);
    }
  }, [newPassword]);

  const handleRunSetup = useCallback(() => {
    setSetupStatus('confirm');
    setSetupError('');
    setSetupCheck(null);
  }, []);

  const handleCancelSetup = useCallback(() => {
    setSetupStatus('idle');
    setSetupError('');
    setSetupCheck(null);
  }, []);

  /**
   * The end-of-setup check (contract row R1). WHY it exists: setup used to declare
   * success the moment `tailscale up` returned — a claim about a command, not about the
   * server. This asks the host what its listener is actually doing and repeats that
   * answer verbatim, including the reason when the answer is no.
   *
   * It stops there deliberately. Nothing here has contacted the user's other device, so
   * nothing here may imply the other device works; the strip says a device still has to
   * be paired.
   */
  const runSetupCheck = useCallback(async () => {
    setSetupStatus('checking');
    const remote = (window as any).claude?.remote;
    const ts = await remote?.detectTailscale?.().catch(() => null);
    if (ts) setTailscale(ts);
    const st: RemoteStatus | null = await remote?.getStatus?.().catch(() => null) ?? null;
    if (st) setRemoteStatus(st);
    setSetupCheck({
      listening: st?.state === 'listening',
      address: ts?.url ?? null,
      // The server's own reason when it has one. A missing status is not evidence of a
      // cause, so it stays null and the panel says so rather than naming a culprit.
      reason: st?.reason ?? null,
    });
    setSetupStatus('checked');
  }, []);

  const handleConfirmSetup = useCallback(async () => {
    try {
      // Check if already installed before trying to install
      const check = await (window as any).claude.remote.detectTailscale();
      if (check?.installed) {
        // Already installed — skip to auth. This is also the path the Sign in and Turn
        // on buttons take, which is why it must not go through the install confirmation.
        setSetupStatus('authenticating');
        setTailscale(check);
        const auth = await (window as any).claude.remote.authTailscale();
        if (auth?.error) {
          setSetupError(String(auth.error));
          setSetupStatus('error');
          return;
        }
        await runSetupCheck();
        return;
      }

      setSetupStatus('installing');
      const result = await (window as any).claude.remote.installTailscale();
      if (result?.success) {
        setSetupStatus('authenticating');
        const auth = await (window as any).claude.remote.authTailscale();
        if (auth?.error) {
          setSetupError(String(auth.error));
          setSetupStatus('error');
          return;
        }
        await runSetupCheck();
      } else {
        // WHY not `|| 'Installation failed'`: a hardcoded fallback reason is an invented
        // cause. Empty means the installer said nothing, and the panel then shows the
        // general error with Report bug / Diagnose instead of naming a culprit.
        setSetupError(result?.error ? String(result.error) : '');
        setSetupStatus('error');
      }
    } catch (err) {
      setSetupError(String(err));
      setSetupStatus('error');
    }
  }, [runSetupCheck]);

  useEffect(() => {
    // WHY subscribe as well as fetch: a bind failure happens once, seconds after launch.
    // Fetching alone shows it only if the panel happened to be open at that moment.
    const off = (window as any).claude?.remote?.onStatus?.((st: RemoteStatus) => setRemoteStatus(st));
    return () => { if (typeof off === 'function') off(); };
  }, []);

  const handleUnpairDevice = useCallback(async (deviceId: string) => {
    // WHY the row goes even when the device is offline: unpairing is a change to the
    // record, not to a connection. Disconnect used to be the only option and left the
    // credential valid, so the device came straight back.
    // WHY the answer is read: the host returns false for an id it does not have — a row
    // the panel is showing from a stale list. Removing it regardless told the user a
    // device had lost access when nothing had changed, which is the same false success
    // in the other direction. On a refusal or a failure the list is re-read instead, so
    // what is on screen is what the host actually has.
    const removed = await (window as any).claude.remote.devices.unpair(deviceId).catch(() => false);
    if (removed === false) {
      const fresh = await (window as any).claude.remote.devices?.list?.().catch(() => null);
      if (Array.isArray(fresh)) setClients(fresh);
      return;
    }
    setClients(prev => prev.filter(c => c.id !== deviceId));
    setConfig(prev => prev ? { ...prev, clientCount: Math.max(0, prev.clientCount - 1) } : prev);
  }, []);

  const handleCopyLink = useCallback(() => {
    if (tailscale?.url) {
      navigator.clipboard.writeText(tailscale.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [tailscale]);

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

        {/* Mesh Devices: renders nothing unless the Mesh switch is on (components/mesh/mesh-gate.tsx). */}
        <MeshRowGate />

        {/* WHY hidden when Devices is on: DECISIONS §3 — the new system replaces remote access inside the apps; never both. Nothing is deleted: with the Mesh off this is exactly as before. */}
        <HideWhenDevicesOn remoteEnabled={config ? !!config.enabled : null}>
          <RemoteButton
            config={config}
            tailscale={tailscale}
            clients={clients}
            loading={loading}
            hasActiveSession={hasActiveSession}
            newPassword={newPassword}
            passwordStatus={passwordStatus}
            copied={copied}
            showSetupQR={showSetupQR}
            showAddDevice={showAddDevice}
            onSetNewPassword={setNewPassword}
            onSetPassword={handleSetPassword}
            onToggleEnabled={handleToggleEnabled}
            enableError={enableError}
            onSetKeepAwake={handleSetKeepAwake}
            saveNotices={{ enabled: enabledNotice, keepAwake: keepAwakeNotice, password: passwordFailed ? <FieldError as="p">Couldn't set the password.</FieldError> : null }}
            onRunSetup={handleRunSetup}
            onConfirmSetup={handleConfirmSetup}
            onCancelSetup={handleCancelSetup}
            setupStatus={setupStatus}
            setupError={setupError}
            setupCheck={setupCheck}
            onUnpairDevice={handleUnpairDevice}
            status={remoteStatus}
            onCopyLink={handleCopyLink}
            onSetShowSetupQR={setShowSetupQR}
            onSetShowAddDevice={setShowAddDevice}
            onReportIssue={(c) => setReportContext(c ?? {})}
          />
        </HideWhenDevicesOn>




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
