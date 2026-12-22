// Every way "back" reaches this window closes the top screen or popup: the Android button and a phone browser's edge swipe.
import { useEffect, useRef } from 'react';
import { usePhoneLayout } from './use-phone-layout';
import { getPlatform } from '../platform';
import { useEscStackEmpty, useEscStackDepth, useDismissTop } from './use-esc-close';
import { useBrowserBackDismiss } from './use-browser-back';

export function useAppBackButton() {
  // Push stack-state changes to the host. On Android, MainActivity uses this
  // to flip OnBackPressedCallback.isEnabled so hardware back is intercepted
  // when an overlay is open and falls through to Android default (background)
  // when nothing is dismissable. On desktop this call is a no-op (preload.ts's
  // window.claude.system.notifyStackState is a stub).
  const escStackEmpty = useEscStackEmpty();
  useEffect(() => {
    window.claude.system?.notifyStackState?.(escStackEmpty);
  }, [escStackEmpty]);

  // Hardware back button (Android) → dismiss top of stack. dismissTop is a
  // hook so we capture it in a ref the WS listener (which lives outside
  // React's render cycle) can read. Re-subscribing the listener on every
  // dismissTop change would churn the WebSocket subscription needlessly.
  const dismissTop = useDismissTop();
  const dismissTopRef = useRef(dismissTop);
  useEffect(() => { dismissTopRef.current = dismissTop; }, [dismissTop]);

  useEffect(() => {
    const handler = () => dismissTopRef.current();
    const unsubscribe = window.claude.system?.onBack?.(handler);
    return unsubscribe;
  }, []);
  // A phone's web browser on remote access: its own Back (the edge swipe) closes the top screen, menu or popup, as the
  // phone app's Back does, instead of leaving YouCoded (hooks/use-browser-back.ts).
  useBrowserBackDismiss(usePhoneLayout() && getPlatform() === 'browser', useEscStackDepth(), dismissTop);
}
