import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// A permission ask is held by three clocks: the app's hold < the relay's backstop < Claude Code's hook
// timeout. If Claude Code's fires first it kills the hook with NO decision and AskUserQuestion waits
// forever. Reads source literals because a relay env override would make a runtime check vacuous.
const repoRoot = path.resolve(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

function literal(file: string, re: RegExp): number {
  const m = read(file).match(re);
  if (!m) throw new Error(`pattern ${re} not found in ${file}`);
  return parseInt(m[1].replace(/_/g, ''), 10);
}

const RELAY_RE = /CLAUDE_RELAY_TIMEOUT \|\| '(\d+)'/;
// The phone runs the desktop backend, so these same files cover it.
const MARGIN_MS = 15 * 60 * 1000;

const desktopRelay = () => literal('desktop/hook-scripts/relay-blocking.js', RELAY_RE);
const desktopCcSeconds = () => literal('desktop/scripts/install-hooks.js', /command: expectedBlockingCmd, timeout: (\d+)/);
const desktopHold = () => literal('desktop/src/main/hook-relay.ts', /APP_HOLD_MS = ([\d_]+)/);

describe('permission-ask timeout tiers', () => {
  it('the app hold is three weeks', () => {
    expect(desktopHold()).toBe(21 * 86_400_000);
  });

  it('the relay backstop is 30 minutes later', () => {
    expect(desktopRelay()).toBe(21 * 86_400_000 + 30 * 60_000);
  });

  it("Claude Code's hook timeout is an hour later than the hold", () => {
    expect(desktopCcSeconds()).toBe(21 * 86_400 + 3_600);
  });

  it('each clock fires strictly before the next, with a real margin', () => {
    expect(desktopHold()).toBeLessThanOrEqual(desktopRelay() - MARGIN_MS);
    expect(desktopRelay()).toBeLessThanOrEqual(desktopCcSeconds() * 1000 - MARGIN_MS);
  });

  it('every value is under the 32-bit setTimeout ceiling (an overflow fires IMMEDIATELY)', () => {
    for (const v of [desktopHold(), desktopRelay(), desktopCcSeconds() * 1000]) {
      expect(v).toBeLessThan(2_147_483_647);
    }
  });

});
