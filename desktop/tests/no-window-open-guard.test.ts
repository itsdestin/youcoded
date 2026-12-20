// Guard: renderer code must not call window.open( directly.
// WHY: the iPhone shell only follows <a> links, so window.open from a button did nothing (Help rows, Donate,
// marketplace Open, changelog). Use openUrl() from src/renderer/open-url.ts (goes through shell.openExternal).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', 'src', 'renderer');
// path -> reason. Only places that ARE the bridge fallback.
const ALLOWED: Record<string, string> = {
  'src/renderer/open-url.ts': 'the helper: last-resort fallback when no bridge exists',
  // WHY: open-url.ts's fallback calls openTab, the one place a tab is opened from code (outside-links-no-opener.test.ts).
  'src/renderer/utils/open-tab.ts': 'the tab opener behind that fallback; adds noopener,noreferrer',
  'src/renderer/remote-shim.ts': 'openExternal on a REMOTE browser, where a new tab is correct',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

describe('no raw window.open in the renderer', () => {
  it('only the allow-listed bridge fallbacks call window.open(', () => {
    const bad: string[] = [];
    for (const f of walk(SRC)) {
      const rel = relative(join(__dirname, '..'), f).split(sep).join('/');
      if (rel in ALLOWED) continue;
      // Comments mentioning it are fine; only flag calls on non-comment lines.
      const hit = readFileSync(f, 'utf8').split('\n').some((l) => /window\.open\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
      if (hit) bad.push(rel);
    }
    expect(bad).toEqual([]);
  });
});
