// The phone's first-session screen: the Sessions tab with a stuck-open "Create your
// first session" card around the welcome form's own fields, so Create is the same.
// Its own piece (drawn by App over the welcome screen) because the Sessions tab only
// exists once there is a chat. No ✕ until then: there is no chat to go back to.
// z-20: it is the page itself (z-30 and up is what Escape closes).
import WallpaperBackdrop from '../WallpaperBackdrop';
import React from 'react';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { ThemeWordmark } from '../brand/theme-wordmark';
import { PhonePlaceFoot, PhonePlaceTop } from './phone-place-nav';
import { ScreenMark } from '../../shoot-mode';

// "No chat yet": every phone screen's ✕ ("Back to chat") hides while true, and the
// Sessions tab shows this screen instead (App's phone navigator).
let noChat = false;
const noChatListeners = new Set<() => void>();
export function setPhoneNoChatYet(v: boolean): void {
  if (noChat === v) return;
  noChat = v;
  noChatListeners.forEach((l) => l());
}
export function phoneNoChatYet(): boolean { return noChat; }
export function usePhoneNoChatYet(): boolean {
  return React.useSyncExternalStore((l) => { noChatListeners.add(l); return () => { noChatListeners.delete(l); }; }, () => noChat, () => false);
}

/** App's wrapper around the welcome form: the phone's first-session screen when `on`, the form unchanged otherwise. */
export function PhoneFirstSessionFrame({ on, children, firstEver = true, settingsBadge, settingsDangerBadge }: {
  on: boolean; firstEver?: boolean; children: React.ReactNode; settingsBadge?: boolean; settingsDangerBadge?: boolean;
}) {
  if (!on) return <>{children}</>;
  return <PhoneFirstSession firstEver={firstEver} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}>{children}</PhoneFirstSession>;
}

/** The first-session screen: the Sessions tab's head, a stuck-open "Create your first session" card, the tab bar. */
function PhoneFirstSession({ children, firstEver, settingsBadge, settingsDangerBadge }: {
  /** false when past chats exist (or are unknown): "Create your first session" would be untrue. */
  firstEver: boolean;
  /** The welcome form's fields and its Create button. */
  children: React.ReactNode;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}) {
  return (
    // data-tab-scope + data-tab-push (below): the pull-up tab bar hides the part of the page it rises over
    // (PhoneTabBar pushParts); unmarked, the card shows through the bar's glass.
    <div data-tab-scope className="phone-page fixed inset-0 z-20 flex flex-col bg-panel" style={{ paddingBottom: 'var(--kb-offset, 0px)' }}>
      <ScreenMark name="welcome/phone-first-session" />
      <WallpaperBackdrop />
      {/* The shared phone head with the Sessions tab's logo; its ✕ is hidden while there is no chat (usePhoneNoChatYet). */}
      <PhonePlaceTop title={<ThemeWordmark className="text-2xl" />} onClose={() => {}} />
      {/* The card sits where the Sessions tab's new-session card does: at the foot, just above the tab bar. */}
      <div data-tab-push className="scroll-mask flex-1 min-h-0 overflow-y-auto scrollbar-none flex flex-col justify-end">
        <div className={`${CARD_LEVEL_1} mx-3 mb-2 p-3 flex flex-col gap-2`} data-guide-anchor="new-session-form">
          <h3 className="text-sm font-semibold text-fg -mt-1">{firstEver ? 'Create your first session' : 'Create a session'}</h3>
          {children}
        </div>
      </div>
      <PhonePlaceFoot current="sessions" settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge} />
    </div>
  );
}
