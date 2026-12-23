// Photo-only build support for `shoot` (scripts/shoot/): named screens open directly. A build-time define
// (`__SHOOT__`, vite.config.ts), so the app and public demo carry none of it. Guard: shoot-build-guard.test.ts.
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

declare const __SHOOT__: boolean;

/** `sub` is the last segment for a screen registered with sub-pages. */
type Opener = (sub?: string) => void;

const openers = new Map<string, Opener>();

/**
* Registers how to open a screen by name (`settings/sound`); `subpages` adds `<name>/<sub>`.
* `enabled` false withdraws it (a hidden copy). Call unconditionally, like any hook.
*/
export function useScreenOpen(name: string, open: Opener, subpages?: readonly string[], enabled = true): void {
  if (!(typeof __SHOOT__ !== 'undefined' && __SHOOT__)) return;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- guarded by a build-time constant, see above
  const ref = useRef(open);
  ref.current = open;
  const subKey = subpages?.join(',') ?? '';
  // eslint-disable-next-line react-hooks/rules-of-hooks -- guarded by a build-time constant, see above
  useEffect(() => {
    // A once-per-session component registers only while on screen, so the visible copy opens.
    if (!enabled) return undefined;
    const names = [name, ...(subKey ? subKey.split(',').map((s) => `${name}/${s}`) : [])];
    names.forEach((n, i) => openers.set(n, (sub) => ref.current(i === 0 ? sub : names[i].slice(name.length + 1))));
    return () => names.forEach((n) => openers.delete(n));
  }, [name, subKey, enabled]);
}

/** Marks a screen's visible surface so `shoot` can prove it is showing. */
export function ScreenMark({ name }: { name: string }) {
  if (!(typeof __SHOOT__ !== 'undefined' && __SHOOT__)) return null;
  return <span data-screen={name} hidden />;
}

/** Installed only by the photo-only boot; `shoot` drives it over CDP. */
export function installScreenDriver(screens: readonly { name: string; session?: string }[]): void {
  if (!(typeof __SHOOT__ !== 'undefined' && __SHOOT__)) return;
  const known = screens.map((s) => s.name);
  const frame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  const waitFor = async (n: string, ms: number) => {
    for (const t0 = performance.now(); performance.now() - t0 < ms; await frame()) if (openers.has(n)) return openers.get(n)!;
    return null;
  };
  const OPENER_WAIT_MS = 10_000;
  (window as any).__youcodedScreens = {
    // The CLI reads the list from here.
    list: () => screens,
    registered: () => [...openers.keys()],
    // Opens every known prefix in order; each must register an opener within OPENER_WAIT_MS
    // (long, because lazy sections mount late under load). A `#state` suffix is the same screen
    // with other practice data.
    async open(name: string): Promise<{ ok: true } | { ok: false; reason: string }> {
      if (!known.includes(name)) return { ok: false, reason: `not in the screen list: ${name}` };
      const base = name.split('#')[0];
      // An entry naming a practice session selects it first ('_' marks a non-screen helper).
      const session = screens.find((s) => s.name === name)?.session;
      if (session) {
        const select = await waitFor('_select-session', OPENER_WAIT_MS);
        if (!select) return { ok: false, reason: 'no _select-session helper registered' };
        select(session);
        await frame();
      }
      const parts = base.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const p = parts.slice(0, i).join('/');
        if (!known.includes(p) && p !== base) continue;
        const open = await waitFor(p, OPENER_WAIT_MS);
        if (!open) return { ok: false, reason: `no opener registered for ${p} (is its component mounted?)` };
        // Drawn before the next one opens: in one shared draw the inner window would register for Escape first.
        flushSync(() => open());
        await frame();
      }
      return { ok: true };
    },
  };
}
