// An IntersectionObserver that records observed elements and fires on demand. A no-op stub never fires, and
// useChunkedReveal falls back only when the global is ABSENT, so a stranded list would pass.
type Cb = (entries: Array<{ isIntersecting: boolean; target: Element }>) => void;
export function installFiringIntersectionObserver() {
  const prev = (globalThis as any).IntersectionObserver;
  const live = new Set<{ cb: Cb; els: Set<Element> }>();
  (globalThis as any).IntersectionObserver = class {
    private rec: { cb: Cb; els: Set<Element> };
    constructor(cb: Cb) { this.rec = { cb, els: new Set() }; live.add(this.rec); }
    observe(el: Element) { this.rec.els.add(el); }
    unobserve(el: Element) { this.rec.els.delete(el); }
    disconnect() { live.delete(this.rec); }
    takeRecords() { return []; }
  };
  return {
    fireAll() {
            // isConnected: a real observer never reports a removed element, so a hook watching a replaced sentinel must not fire.
      for (const r of [...live]) {
        const entries = [...r.els].filter((el) => el.isConnected).map((target) => ({ isIntersecting: true, target }));
        if (entries.length) r.cb(entries);
      }
    },
    restore() { (globalThis as any).IntersectionObserver = prev; },
  };
}
