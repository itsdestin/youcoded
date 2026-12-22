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
  /** Run a slash command through the slash dispatcher — the path that reaches a
   *  native session's harness. onSendInput pipes raw text at a PTY those
   *  sessions do not have, which is why the theme-build button was dead there. */
  onRunCommand?: (command: string) => void;
  hasActiveSession: boolean;
  // Task 10: Settings → Specialists needs the active conversation's working
  // folder so the roster it shows includes that project's OWN .claude/agents
  // specialists, not just the two global sources. Undefined when there is no
  // active session — the section just shows the global sources then.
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
  // Help & feedback → "Show me around" replays the buddy's tour (first-run
  // guide design 2026-09-10 §1.6). The phone app has no tour.
  onShowMeAround?: () => void;
}

function SettingsPanel({ open, onClose, onSendInput, onRunCommand, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, specialistsAutoOpen, onSpecialistsAutoOpenHandled, onShowMeAround }: Props) {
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

// WHY (2026-10-05): the shell re-renders on every session switch and used to rebuild this whole
// tree each time while closed. See memo-while-closed.ts.
export default memoWhileClosed(SettingsPanel);
