// At most one call per `ms`, but a call that arrives inside the wait is never lost: one call is made when the wait ends.
// WHY (review T4): the windows are poked when the chat list changes; a poke inside the first second was dropped, so the last change (a file placed a moment after the one before it) was never announced and a row stayed stale.
export interface TrailingThrottle { call(): void; cancel(): void }
export function trailingThrottle(fn: () => void, ms: number, clock: { now(): number; setTimeout(f: () => void, ms: number): { unref?: () => void } & object; clearTimeout(t: object): void } = { now: () => Date.now(), setTimeout: (f, m) => setTimeout(f, m), clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) }): TrailingThrottle {
  let last = -Infinity; let timer: object | null = null;
  const fire = (): void => { last = clock.now(); fn(); };
  return {
    call: () => {
      const wait = ms - (clock.now() - last);
      if (wait <= 0) { if (timer) { clock.clearTimeout(timer); timer = null; } fire(); return; }
      if (timer) return;
      const t = clock.setTimeout(() => { timer = null; fire(); }, wait); (t as { unref?: () => void }).unref?.(); timer = t;
    },
    cancel: () => { if (timer) { clock.clearTimeout(timer); timer = null; } },
  };
}
