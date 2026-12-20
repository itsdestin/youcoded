// deferred-screen.tsx — a screen whose code loads apart from the app's startup code (2026-10-22 phone speed).
//
// WHY not React.lazy: these screens are mounted all the time (closed) so they keep their state, and React.lazy would
// load them on that first, closed render — the very download this exists to move. A deferred screen renders nothing
// until `load` is true (the screen is opened, or state/screens-ready.ts says the phone has drawn its conversation), then
// loads its code once and stays. A failed load (a phone offline) is tried again the next time `load` turns true, instead
// of being remembered as React.lazy would, so a screen is never lost for the rest of the session.
import { useEffect, useState, type ComponentType } from 'react';
import ErrorBoundary from './ErrorBoundary';
import { ErrorState } from './ui';

/** What every deferred screen also takes (iPhone lifecycle fix, webkit-code W2). All optional: a screen without them behaves as before
 *  except that a crash inside it is now contained to that screen. */
interface ScreenSafety {
  /** What the person calls this screen, for "<name> stopped working". */
  crashName?: string;
  /** True while the person has this screen open (as opposed to `load`, which is also true when it is only being fetched ahead). A failed
   *  load is shown only then, and closing then reopening the screen tries again. */
  wanted?: boolean;
  /** How to leave this screen if it crashes. */
  crashClose?: () => void;
}

export type DeferredScreen<P> = ComponentType<P & { load: boolean } & ScreenSafety> & { preload(): void };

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
    // WHY (webkit-code W2): a screen whose code failed to load used to do nothing at all when tapped. `failed` is shown (only while
    // the person wants the screen) as a notice with Try again; `attempt` makes Try again run the effect once more.
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (Screen || !load) return;
      let live = true;
      setFailed(false);
      fetchScreen().then((screen) => { if (live) setScreen(() => screen); }, (err) => { console.warn('[deferred-screen] could not load', err); if (live) setFailed(true); });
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
              onRetry={() => setAttempt((a) => a + 1)}
              moreActions={crashClose ? [{ label: 'Close', onClick: () => { crashClose(); setFailed(false); } }] : undefined}
            />
          </div>
        </div>
      );
    }
    // WHY overlay only while wanted (2026-12-19 review): a screen pre-loaded but never opened (wanted false) that crashed
    // drew a full-screen notice over whatever the person was doing; now it draws nothing until they open it, and opening
    // it (resetOn) gives it a fresh try.
    return Screen ? (
      <ErrorBoundary name={crashName ?? 'This screen'} overlay={wanted === true} quiet={wanted === false} onClose={crashClose} resetOn={wanted}>
        <Screen {...(rest as unknown as P)} />
      </ErrorBoundary>
    ) : null;
  }
  return Object.assign(Deferred, { preload: () => { fetchScreen().catch(() => { /* tried again when opened */ }); } });
}
