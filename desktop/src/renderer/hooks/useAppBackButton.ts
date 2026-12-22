// Every way "back" reaches this window closes the top screen or popup: the Android button and a phone browser's edge swipe.
import { useEffect, useRef } from 'react';
import { usePhoneLayout } from './use-phone-layout';
import { getPlatform } from '../platform';
import { useEscStackEmpty, useEscStackDepth, useDismissTop } from './use-esc-close';
import { useBrowserBackDismiss } from './use-browser-back';

export function useAppBackButton() {
  // Android takes hardware Back only while something can be dismissed. A no-op on desktop.
  const escStackEmpty = useEscStackEmpty();
  useEffect(() => {
    window.claude.system?.notifyStackState?.(escStackEmpty);
  }, [escStackEmpty]);

  // Hardware Back dismisses the top layer, through a ref so the listener is not re-added.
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
