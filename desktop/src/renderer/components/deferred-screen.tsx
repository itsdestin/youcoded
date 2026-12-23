// A screen whose code loads apart from startup. Not React.lazy: these screens are
// mounted closed to keep state, which would load them at once, and lazy remembers
// a failed load forever. Nothing renders until `load` is true; a failure is retried
// the next time it turns true.
import { useEffect, useRef, useState, type ComponentType } from 'react';
import ErrorBoundary from './ErrorBoundary';
import { ErrorState } from './ui';
import { CODE_NOT_LOADED } from '../utils/code-not-loaded';
import { reloadAfterOfficeSave } from './office/office-store';

/** What every deferred screen also takes; a crash is contained to the screen. */
interface ScreenSafety {
  /** What the person calls this screen, for "<name> stopped working". */
  crashName?: string;
  /** True while the person has it open (`load` is also true when only fetching ahead).
   *  A failed load shows only then. */
  wanted?: boolean;
  /** How to leave this screen if it crashes. */
  crashClose?: () => void;
}

export type DeferredScreen<P> = ComponentType<P & { load: boolean } & ScreenSafety> & { preload(): void };

/** The one reload for a piece of the app that did not load: Office documents save first.
 *  WHY ask first: over the network, reloading while the computer is unreachable swaps the running app for the
 *  browser's own error page. Not asked for a page from disk, which cannot be unreachable. */
export function reloadIfReachable(): void {
  const reload = () => reloadAfterOfficeSave(() => location.reload());
  if (!/^https?:$/.test(location.protocol)) { reload(); return; }
  fetch(location.href.split('#')[0], { cache: 'no-store' }).then(
    (r) => { if (r.ok) reload(); },
    () => { /* benign: still unreachable; the card stays, and says to check the connection */ },
  );
}

export function deferredScreen<P extends object>(importScreen: () => Promise<ComponentType<P>>): DeferredScreen<P> {
  let loaded: ComponentType<P> | null = null;
  let loading: Promise<ComponentType<P>> | null = null;
  const fetchScreen = () => (loading ??= importScreen().then(
    (screen) => (loaded = screen),
    (err) => { loading = null; throw err; },
  ));

  function Deferred(props: P & { load: boolean } & ScreenSafety) {
    const { load, crashName, wanted, crashClose, ...rest } = props;
    const [Screen, setScreen] = useState<ComponentType<P> | null>(() => loaded);
    // `failed` shows a notice with Try again; `attempt` re-runs the effect.
    const [failed, setFailed] = useState(false);
    const needsReload = useRef(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (Screen || !load) return;
      let live = true;
      setFailed(false);
      fetchScreen().then((screen) => { if (live) setScreen(() => screen); }, (err) => { console.warn('[deferred-screen] could not load', err); needsReload.current = CODE_NOT_LOADED.test(String(err?.message)); if (live) setFailed(true); });
      return () => { live = false; };
    }, [Screen, load, wanted, attempt]);
    const name = crashName ?? 'This screen';
    if (!Screen && failed && wanted) {
      return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-canvas">
          <div className="w-full max-w-md space-y-2">
            <ErrorState
              title={`${name} didn’t load`}
              explainer="The screen didn’t finish loading. Check your connection and try again."
              onRetry={() => (needsReload.current ? reloadIfReachable() : setAttempt((a) => a + 1))}
              moreActions={crashClose ? [{ label: 'Close', onClick: () => { crashClose(); setFailed(false); } }] : undefined}
            />
          </div>
        </div>
      );
    }
    // Overlay only while wanted: a pre-loaded screen that crashed must not cover others.
    return Screen ? (
      <ErrorBoundary name={crashName ?? 'This screen'} overlay={wanted === true} quiet={wanted === false} onClose={crashClose} resetOn={wanted}>
        <Screen {...(rest as unknown as P)} />
      </ErrorBoundary>
    ) : null;
  }
  return Object.assign(Deferred, { preload: () => { fetchScreen().catch(() => { /* tried again when opened */ }); } });
}
