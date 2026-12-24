import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { liftGpuCrashLimit, gateKeepingGpuLimit } from '../src/main/quit-gpu-limit';

// A logout or shutdown signals every process of the app at once: Chromium's helpers die while the app is still
// saving, it cannot restart the drawing one, and it ends the app on the spot ("GPU process isn't usable").
function fakeApp() {
  const switches = new Set<string>();
  return { switches, commandLine: { appendSwitch: (s: string) => { switches.add(s); }, removeSwitch: (s: string) => { switches.delete(s); } } };
}
const LIMIT_OFF = 'disable-gpu-process-crash-limit';

describe('the GPU crash limit while quitting', () => {
  it('is lifted for a quit that goes ahead', () => {
    const app = fakeApp();
    liftGpuCrashLimit(app);
    expect(gateKeepingGpuLimit(app, () => true)()).toBe(true);
    expect([...app.switches]).toEqual([LIMIT_OFF]);
  });

  it('comes back when the quit is held for unsaved files', () => {
    const app = fakeApp();
    liftGpuCrashLimit(app);
    expect(gateKeepingGpuLimit(app, () => false)()).toBe(false);
    expect([...app.switches]).toEqual([]);
  });

  // A signal that arrives while the app is still starting reaches before-quit, with the helpers already dying.
  it('main.ts lifts it first thing in before-quit, before anything waits', () => {
    const main = readFileSync(join(__dirname, '../src/main/main.ts'), 'utf8');
    const handler = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf('registerInstallExit('));
    expect(handler.indexOf('liftGpuCrashLimit(app)')).toBeGreaterThan(-1);
    expect(handler.indexOf('liftGpuCrashLimit(app)')).toBeLessThan(handler.indexOf('shuttingDown'));
    expect(handler).toMatch(/gate: gateKeepingGpuLimit\(app, /);
  });
});
