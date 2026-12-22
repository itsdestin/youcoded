// The list of settings rows, one list for every kind of screen (computer, phone app, browser).
declare const __APP_VERSION__: string;
// Baked in by Vite from YOUCODED_BUILD_CHANNEL: '' for release builds, 'BETA' for test builds (src/shared/version-line.ts).
declare const __BUILD_CHANNEL__: string;
import React, { useState } from 'react';
import { isAndroid, getCapabilities } from '../platform';
import { prefersTouchInput } from '../utils/touch-input';
import { useScreenOpen } from '../shoot-mode';
import { workbenchReportContext } from '../ticket-practice';
import { formatVersionLine } from '../../shared/version-line';
import { useDefaultsSaver } from '../hooks/useDefaultsSaver';
import { useEditableSessionDefaults } from '../hooks/useSessionDefaults';
import { usePhoneAbout } from './use-phone-about';
import AccountSection from './AccountSection';
import AssistantSettingsRow from './assistant-settings/AssistantSettings';
import ThemeButton from './AppearanceSettings';
import BuddyButton from './BuddySettings';
import SoundButton from './SoundSettings';
import PerformanceButton from './PerformanceButton';
import SyncSection from './SyncPanel';
import ConnectToDesktopButton from './ConnectToDesktop';
import RemoteAccessSettings from './RemoteAccessSettings';
import ShortcutsPopup from './ShortcutsPopup';
import AboutPopup from './AboutPopup';
import { DonateConfirm } from './DonateConfirm';
import { HelpPopup } from './HelpPopup';
import { BugReportPopup } from './development/BugReportPopup';
import type { ReportContext } from './development/ReportDesign';
import { ContributePopup } from './development/ContributePopup';
import { SettingRow } from './ui';

// Both are Vite `define` substitutions, so they're constants at module scope.
// The typeof guard covers paths where the define isn't applied (unit tests).
const desktopVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';
const desktopChannel = typeof __BUILD_CHANNEL__ !== 'undefined' ? __BUILD_CHANNEL__ : '';

export interface SettingsBodyProps {
  open: boolean;
  onSendInput: (text: string) => void;
  onRunCommand?: (command: string) => void;
  activeSessionCwd?: string;
  onOpenThemeMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  onOpenClaudePreferences?: () => void;
  syncAutoOpen?: boolean;
  onSyncAutoOpenHandled?: () => void;
  providersAutoOpen?: boolean;
  onProvidersAutoOpenHandled?: () => void;
  specialistsAutoOpen?: boolean;
  onSpecialistsAutoOpenHandled?: () => void;
  onShowMeAround?: () => void;
}

export default function SettingsBody({ open, onSendInput, onRunCommand, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, specialistsAutoOpen, onSpecialistsAutoOpenHandled, onShowMeAround }: SettingsBodyProps) {
  // The phone app (Android and iPhone): no sound, remote access or shortcuts of its own; it connects to a computer instead.
  const phoneApp = isAndroid();
  const { defaults, setDefaults, loaded } = useEditableSessionDefaults(open);
  const handleDefaultsChange = useDefaultsSaver(defaults, setDefaults, (updates) => window.claude.defaults?.set?.(updates));
  const phoneAbout = usePhoneAbout(open);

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

  // The phone waits for its first readings, so it never draws a default or a version it has not been told.
  if (phoneApp && (!loaded || phoneAbout.loading)) {
    return (
      <div className="flex-1 flex items-center justify-center text-fg-muted text-sm">
        Loading...
      </div>
    );
  }

  const about = phoneApp ? phoneAbout.about : { version: desktopVersion, channel: desktopChannel };

  return (
    <>
      <div className="flex-1 px-4 pt-2 pb-4 space-y-2">{/* WHY pt-2: header-line gap = the 8px between rows (Destin, surface-levels#SL-13) */}

        {/* Account leads the stack — your identity is the first thing settings should show (Destin, 2026-07-08).
            GitHub (and future providers) live inside it on the Connected accounts page. */}
        <AccountSection />

        {/* Assistant settings sits right under Account (Destin, 2026-09-08). Claude Code's own preferences
            popup is offered on a computer only. */}
        <AssistantSettingsRow
          defaults={defaults}
          onDefaultsChange={handleDefaultsChange}
          cwd={activeSessionCwd}
          onOpenClaudePreferences={phoneApp ? undefined : onOpenClaudePreferences}
          autoOpen={providersAutoOpen || specialistsAutoOpen}
          autoOpenPage={specialistsAutoOpen ? 'specialists' : 'cloud'}
          onAutoOpenHandled={specialistsAutoOpen ? onSpecialistsAutoOpenHandled : onProvidersAutoOpenHandled}
        />

        <ThemeButton onSendInput={onSendInput} onRunCommand={onRunCommand} onOpenMarketplace={onOpenThemeMarketplace} onPublishTheme={onPublishTheme} />

        {/* WHY hidden wherever the buddy cannot exist: the floater is a separate always-on-top computer window. Asks the
            screen's own `buddy` ability (shared/capabilities.ts) instead of guessing from the device kind, so a laptop
            on remote access no longer shows a row that cannot act. */}
        {getCapabilities().buddy && <BuddyButton />}

        {!phoneApp && <SoundButton />}

        <PerformanceButton />

        {/* WHY hidden where `cloudSync` is false (the iPhone, card #352; Destin 2026-12-12 "we can hide github for
            now"): GitHub sync and Drive backup both need a program iOS cannot start, so every choice inside was a dead
            end. Bringing it back is card #352. */}
        {getCapabilities().cloudSync && <SyncSection autoOpen={syncAutoOpen} onAutoOpenHandled={onSyncAutoOpenHandled} />}

        {phoneApp
          ? <ConnectToDesktopButton />
          : <RemoteAccessSettings open={open} onReportIssue={(c) => setReportContext(c ?? {})} />}

        {/* Help & feedback — the tour, tips, the community, bug reports, the
            version (first-run guide design 2026-09-10 §1.6). */}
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
          description={phoneApp ? 'Feedback, contributing' : 'Tour, tips, feedback, contributing'}
          onClick={() => setShowHelp(true)}
          // data-guide-anchor (on the wrapper above): the tour's last stop presses this row to open the page it
          // talks about. SettingRow forwards no data attributes, hence the wrapper.
        />
        </div>
        <HelpPopup
          open={showHelp}
          onClose={() => setShowHelp(false)}
          onShowMeAround={phoneApp ? undefined : onShowMeAround}
          onOpenBug={() => { setShowHelp(false); setReportContext({}); }}
          onOpenContribute={() => { setShowHelp(false); setShowContribute(true); }}
        />
        <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
        <ContributePopup open={showContribute} onClose={() => setShowContribute(false)} />

        {/* WHY hidden on touch screens (the phone app and phone browsers): no physical keyboard, so a hotkey list is noise. */}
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

        {about && (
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
              description={formatVersionLine(about)}
              onClick={() => setShowAbout(true)}
            />
            <AboutPopup
              open={showAbout}
              onClose={() => setShowAbout(false)}
              platform={phoneApp ? 'android' : 'desktop'}
              {...about}
            />
          </>
        )}
      </div>
    </>
  );
}
