import WallpaperBackdrop from './WallpaperBackdrop';
import './SettingsDrawer.css';
import React, { useState, useEffect } from 'react';
import { useScrollFade } from '../hooks/useScrollFade';
import { Scrim } from './overlays/Overlay';
import { useEscClose } from '../hooks/use-esc-close';
import { useDialogFocus } from './ui/use-dialog-focus';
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
  /** onSendInput only types at a terminal, which native sessions lack; this goes to the harness. */
  onRunCommand?: (command: string) => void;
  // The active conversation's folder, so Specialists also lists that project's .claude/agents.
  activeSessionCwd?: string;
  onOpenThemeMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  // Opens Claude Code's /config popup. Computer only.
  onOpenClaudePreferences?: () => void;
  syncAutoOpen?: boolean;
  remoteAutoOpen?: boolean;
  onRemoteAutoOpenHandled?: () => void;
  onSyncAutoOpenHandled?: () => void;
  providersAutoOpen?: boolean;
  onProvidersAutoOpenHandled?: () => void;
  assistantPageAutoOpen?: 'specialists' | 'assistants' | 'local' | null;
  onAssistantPageAutoOpenHandled?: () => void;
  // Replays the buddy's tour; the phone app has none.
  onShowMeAround?: () => void;
}

function SettingsPanel({ open, onClose, onSendInput, onRunCommand, activeSessionCwd, onOpenThemeMarketplace, onPublishTheme, onOpenClaudePreferences, syncAutoOpen, onSyncAutoOpenHandled, remoteAutoOpen, onRemoteAutoOpenHandled, providersAutoOpen, onProvidersAutoOpenHandled, assistantPageAutoOpen, onAssistantPageAutoOpenHandled, onShowMeAround }: Props) {
  const isTop = useEscClose(open, onClose);
  const focusRef = useDialogFocus(open, isTop, undefined, true);
  const phone = usePhoneLayout();
  const noChatYet = usePhoneNoChatYet();
  // `animating` cheapens blur during the slide and keeps the Scrim mounted while closing;
  // `hasOpened` prevents a stale scrim on first render.
  const [animating, setAnimating] = useState(false);
  const [hasOpened, setHasOpened] = useState(open);
  const outerScrollRef = useScrollFade<HTMLDivElement>();
  // Phone tab bar only while open or sliding out. Set during render so it is in the first frame.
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
    // Fallback if transitionend never fires (backgrounded tab).
    const t = setTimeout(() => setAnimating(false), 350);
    return () => clearTimeout(t);
  }, [open]);

  const scrimVisible = hasOpened && (open || animating);

  return (
    <>
      {scrimVisible && (
        <Scrim
          layer={1}
          onClick={onClose}
          // usePhonePlaceSwipe finds this dimming layer as the element just before the panel: keep them
          // adjacent.
          style={{
            WebkitAppRegion: 'no-drag',
            opacity: open ? 1 : 0,
            transition: 'opacity 300ms ease-out',
            pointerEvents: open ? 'auto' : 'none',
          } as React.CSSProperties}
        />
      )}

      {/* Outer slides, inner carries the glass: backdrop-filter breaks on a transformed element. */}
      <div
        // Below 640px a full-screen page; on a phone it comes in from the right.
        data-tab-scope
        ref={focusRef}
        role="group"
        aria-label="Settings panel"
        // Closed, it is only slid off screen: inert keeps its buttons out of the Tab order.
        inert={!open}
        className={`fixed top-0 left-0 h-full z-50 transform transition-transform duration-300 ease-out overlay-no-drag ${
          phone ? `w-full phone-page-shell phone-page ${open ? 'translate-x-0' : 'translate-x-full'}` : `w-80 max-sm:w-full ${open ? 'translate-x-0' : '-translate-x-full'}`
        }`}
        style={{ WebkitAppRegion: 'no-drag', willChange: 'transform' } as React.CSSProperties}
        onTransitionEnd={(e) => {
          if (e.propertyName === 'transform') setAnimating(false);
        }}
      >
        <div
          className={`settings-drawer flex flex-col h-full ${phone ? '' : 'border-r border-edge-dim'}`}
          data-animating={animating ? 'true' : undefined}
        >
          {phone && <WallpaperBackdrop />}
          {/* Header outside the scroller so it does not fade. settings-drawer-header clears macOS
              traffic lights. */}
          <div className={phone ? 'settings-drawer-header dialog-header shrink-0 flex items-center justify-between gap-2 min-h-12 px-3 py-2' : 'settings-drawer-header shrink-0 flex items-center justify-between px-4 py-3'}>
            <h2 className={phone ? 'text-xl font-semibold text-fg truncate' : 'text-base font-medium text-fg'}>Settings</h2>
            {/* No chat to go back to until the first one exists. */}
            {!(phone && noChatYet) && <CloseButton
              onClick={onClose}
              label={phone ? 'Back to chat' : 'Close settings'}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            />}
          </div>
          <ScreenMark name="settings" />

          {/* data-tab-push: PhoneTabBar pushes this up. A wrapper keeps the list's own scroll fade. */}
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
              remoteAutoOpen={remoteAutoOpen}
              onRemoteAutoOpenHandled={onRemoteAutoOpenHandled}
              onSyncAutoOpenHandled={onSyncAutoOpenHandled}
              providersAutoOpen={providersAutoOpen}
              onProvidersAutoOpenHandled={onProvidersAutoOpenHandled}
              assistantPageAutoOpen={assistantPageAutoOpen}
              onAssistantPageAutoOpenHandled={onAssistantPageAutoOpenHandled}
              onShowMeAround={onShowMeAround}
              onChatStarted={onClose}
              onLeave={onClose}
            />
          </div>
          </div>
          {phone && footOn && <PhonePlaceFoot current="settings" />}
        </div>
      </div>
    </>
  );
}


// Keeps a closed panel from re-rendering on every session switch.
export default memoWhileClosed(SettingsPanel);
