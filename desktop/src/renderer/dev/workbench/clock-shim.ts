// Workbench-only clock: "now" reads 08:00 local today at page load, then keeps ticking. The made-up chats
// are dated 07:40 today, and "19m ago" labels read the page clock, so screenshots would differ by hour.
// 
// Only `Date.now()` and argument-less `new Date()` / `Date()` shift, by a constant: timers, elapsed
// counters and `performance.now()` are unchanged, as are `new Date(x)`, `Date.parse` and `Date.UTC`.
// 
// Never in the real app: build-time condition plus `?mode=workbench`. This must be the FIRST import of
// index.tsx so module-load code sees the shifted clock. `?realClock=1` turns it off.
import { fixtureNow } from './fixtures/clock';

// @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
if ((import.meta.env.DEV || import.meta.env.VITE_WORKBENCH === '1') && typeof location !== 'undefined') {
  const q = new URLSearchParams(location.search);
  if (q.get('mode') === 'workbench' && q.get('realClock') !== '1') {
    const RealDate = Date;
    const delta = fixtureNow(RealDate.now()) - RealDate.now();
    const shiftedNow = () => RealDate.now() + delta;
    const ShiftedDate = new Proxy(RealDate, {
      get(target, prop, receiver) {
        if (prop === 'now') return shiftedNow;
        return Reflect.get(target, prop, receiver);
      },
      construct(target, args, newTarget) {
        // Only the no-argument form means "now". newTarget keeps `extends Date` and Reflect.construct working.
        return Reflect.construct(target, args.length ? args : [shiftedNow()], newTarget);
      },
      apply(target) {
        return new target(shiftedNow()).toString();
      },
    });
    // So `new Date().constructor === Date`.
    Object.getPrototypeOf(new RealDate()).constructor = ShiftedDate;
    (globalThis as { Date: DateConstructor }).Date = ShiftedDate;
  }
}
