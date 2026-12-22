import WallpaperBackdrop from './WallpaperBackdrop';
import './SettingsDrawer.css';
import React, { useState, useEffect } from 'react';
import { useScrollFade } from '../hooks/useScrollFade';
import { Scrim } from './overlays/Overlay';
import { useEscClose } from '../hooks/use-esc-close';
import { PhonePlaceFoot } from './header/phone-place-nav';
import { usePhoneNoChatYet } from './header/phone-first-session';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import { memoWhileClosed } from './memo-while-closed';
import { ScreenMark } from '../shoot-mode';
import SettingsBody from './SettingsBody';
import { CloseButton } from './ui';

interface Props {
  open: boolean;
  onClose: () => void;
  onSendInput: (text: string) => void;
  /** Runs a slash command through the dispatcher, which reaches a native session's harness; onSendInput only types
   * at a terminal, which those sessions do not have. */
  onRunCommand?: (command: string) => void;
  hasActiveSession: boolean;
  // The active conversation's folder, so Specialists also lists that project's own .claude/agents. Undefined with no
  // active session.
  activeSessionCwd?: string;
  onOpenThemeMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  // Opens Claude Code's preferences popup (/config). Consumed by the Model
  // Providers page's Claude Code section. Computer only.
  onOpenClaudePreferences?: () => void;
  syncAutoOpen?: boolean;
  onSyncAutoOpenHandled?: () => void;
  // Deep links: open Assistant settings on mount, on the providers or the specialists page.
  providersAutoOpen?: boolean;
  onProvidersAutoOpenHandled?: () => void;
  specialistsAutoOpen?: boolean;
  onSpecialistsAutoOpenHandled?: () => void;
  // Help & feedback → "Show me around" replays the buddy's tour. The phone app has no tour.
  onShowMeAround?: () => void;
}

function SettingsPanel({ open, onClose, onSendInput, onRunCommand, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, specialistsAutoOpen, onSpecialistsAutoOpenHandled, onShowMeAround }: Props) {
  useEscClose(open, onClose);
  // Phone layout: Settings is a page pushed from the full-screen menu, not the desktop drawer (render below).
  const phone = usePhoneLayout();
  const noChatYet = usePhoneNoChatYet();
  // `animating` marks the 300ms slide so CSS can cheapen the blur, and keeps the Scrim mounted while closing.
  // `hasOpened` stops a stale scrim on first render.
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

      {/* Outer element slides (transform), inner one carries the glass: Chrome's backdrop-filter breaks on a
          transformed element. `data-animating` cheapens it during the slide. */}
      <div
        // Below 640px it is a full-screen page: the w-80 drawer was narrower than its own popups. On a phone it is
        // pushed from the menu, so it comes in from the right (globals.css "Phone pages").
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
          // No right-hand line on a phone: that line is the edge of the computer's side drawer, and here the page
          // fills the screen.
          className={`settings-drawer flex flex-col h-full ${phone ? '' : 'border-r border-edge-dim'}`}
          data-animating={animating ? 'true' : undefined}
        >
          {phone && <WallpaperBackdrop />}
          {/* Header, outside the scrolling body so it does not fade. Keep it (with the shared ✕): it says which
              drawer this is. `settings-drawer-header` clears macOS's traffic lights. */}
          {/* The phone's header matches the ☰ menu's head. */}
          <div className={phone ? 'settings-drawer-header dialog-header shrink-0 flex items-center justify-between gap-2 min-h-12 px-3 py-2' : 'settings-drawer-header shrink-0 flex items-center justify-between px-4 py-3'}>
            {/* The phone has the same title-left, ✕-right header as Projects, Pages and Games; ✕ goes back to the
                chat. */}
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
            <SettingsBody
              open={open}
              onSendInput={onSendInput}
              onRunCommand={onRunCommand}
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
          </div>
          </div>
          {/* Phone: the tab bar stays at the foot, as under Projects, Pages and Games. */}
          {phone && footOn && <PhonePlaceFoot current="settings" />}
        </div>
      </div>
    </>
  );
}


// The shell re-renders on every session switch; this keeps a closed panel from being rebuilt each time (memo-while-
// closed.ts).
export default memoWhileClosed(SettingsPanel);
