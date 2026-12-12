// The chat-list poke: one at once, then at most one a second, and the last change inside the wait still gets its poke.
import { describe, expect, it } from 'vitest';
import { trailingThrottle } from '../../src/main/mesh/trailing-throttle';

function clock() {
  let now = 0; const timers: Array<{ at: number; f: () => void; on: boolean }> = [];
  return {
    now: () => now, setTimeout: (f: () => void, ms: number) => { const t = { at: now + ms, f, on: true }; timers.push(t); return t; }, clearTimeout: (t: object) => { (t as { on: boolean }).on = false; },
    advance(ms: number) { now += ms; for (const t of [...timers]) if (t.on && t.at <= now) { t.on = false; t.f(); } },
  };
}
describe('trailing throttle', () => {
  it('pokes at once, drops nothing inside the second (one poke when it ends), and a cancel stops it', () => {
    const c = clock(); let n = 0; const t = trailingThrottle(() => { n++; }, 1000, c as never);
    t.call(); expect(n).toBe(1);
    c.advance(100); t.call(); t.call(); expect(n).toBe(1);        // inside the second: waits, once
    c.advance(899); expect(n).toBe(1); c.advance(1); expect(n).toBe(2);
    c.advance(5000); t.call(); expect(n).toBe(3);                  // quiet for long: at once again
    c.advance(10); t.call(); t.cancel(); c.advance(2000); expect(n).toBe(3);
  });
});
