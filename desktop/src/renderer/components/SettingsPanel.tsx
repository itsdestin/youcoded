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
import SyncSection from './SyncPanel';
import { InfoIconButton } from './SettingsExplainer';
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
import { Button, CARD_LEVEL_1, CloseButton, Slider, TextInput, RadioGroup, SegmentedTabs, Dialog, SettingRow, Callout, ErrorState, SectionLabel } from './ui';
import { plainMessage } from '../utils/ipc-error';
import { useDefaultsSaver } from '../hooks/useDefaultsSaver';
import { useEditableSessionDefaults } from '../hooks/useSessionDefaults';
import RemoteAccessSettings from './RemoteAccessSettings';
import ShortcutsPopup from './ShortcutsPopup';
import SoundButton from './SoundSettings';
import ThemeButton from './AppearanceSettings';
import BuddyButton from './BuddySettings';
import ConnectToDesktopButton from './ConnectToDesktop';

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

// WHY there is no "Package tier" row any more (Destin, 2026-12-07): the old Android app installed extra programs per
// tier; since the 2026-10-14 rebuild neither phone could act on the choice (both answered "Core" and installed
// nothing), so the row let people pick something that silently did nothing. Removed on both phones.

// ─── Android Settings ───────────────────────────────────────────────────────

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
