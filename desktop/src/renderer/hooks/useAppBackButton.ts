// Every way "back" reaches this window closes the top screen or popup: the Android button and a phone browser's edge swipe.
import { useEffect, useRef } from 'react';
import { usePhoneLayout } from './use-phone-layout';
import { getPlatform } from '../platform';
import { useEscStackEmpty, useEscStackDepth, useDismissTop } from './use-esc-close';
import { useBrowserBackDismiss } from './use-browser-back';

export function useAppBackButton() {
  // Android takes hardware Back only while something can be dismissed.
  const escStackEmpty = useEscStackEmpty();
  useEffect(() => {
    window.claude.system?.notifyStackState?.(escStackEmpty);
  }, [escStackEmpty]);

  // Through a ref, so the listener stays.
  const dismissTop = useDismissTop();
  const dismissTopRef = useRef(dismissTop);
  useEffect(() => { dismissTopRef.current = dismissTop; }, [dismissTop]);

  useEffect(() => {
    const handler = () => dismissTopRef.current();
    const unsubscribe = window.claude.system?.onBack?.(handler);
    return unsubscribe;
  }, []);
  // In a phone browser on remote access, Back closes the top layer instead of leaving (hooks/use-browser-back.ts).
  useBrowserBackDismiss(usePhoneLayout() && getPlatform() === 'browser', useEscStackDepth(), dismissTop);
}
