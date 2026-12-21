// WHY: a page opened in a new browser tab can reach back to the tab that opened it (`window.opener`) and send it somewhere else, such as a fake
// sign-in page. In a visiting browser that tab is the app. So every outside page opens without that handle: from code through one function,
// `openTab`, and from a link through `rel="noopener"`. (On the computer itself the app hands outside pages to the system browser.)
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertScopeIsPopulated, lineAt, readStripped, relPath, RENDERER } from './helpers/guard-scope';
import { openTab } from '../src/renderer/utils/open-tab';

const HELPER = 'utils/open-tab.ts';
const files = (readdirSync(RENDERER, { recursive: true }) as string[])
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f)).map((f) => join(RENDERER, f));
const OPENS = /\b(?:window|globalThis|self)\s*(?:\?\.|\.)\s*open\s*(?:\?\.)?\s*\(/g;
const NEW_TAB = /target\s*=\s*(?:\{\s*)?\\?["'`]_blank|setAttribute\(\s*['"]target['"]\s*,\s*['"]_blank/g;
/** The rest of the tag (or, for a link built in code, the next few lines) carries `rel` with noopener. */
const safeRel = (after: string) => /rel\b[^>]{0,12}noopener/.test(after.slice(0, 300));

describe('outside pages opened in a browser tab', () => {
  it('openTab gives the new page no way back to the app, and does not tell it the address the app is at', () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    try { openTab('https://example.com'); } finally { vi.unstubAllGlobals(); }
    expect(open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
  });

  it('only openTab opens a tab from code', () => {
    assertScopeIsPopulated(files, 300);
    const found = files.flatMap((f) => {
      const src = readStripped(f);
      return [...src.matchAll(OPENS)].map((m) => `${relPath(f).replaceAll('\\', '/')}:${lineAt(src, m.index)}`);
    }).filter((at) => !at.includes(HELPER));
    expect(found).toEqual([]);
  });

  it('every link that opens a new tab says noopener', () => {
    let links = 0;
    const bad = files.flatMap((f) => {
      const src = readStripped(f);
      return [...src.matchAll(NEW_TAB)].flatMap((m) => { links += 1; return safeRel(src.slice(m.index)) ? [] : [`${relPath(f)}:${lineAt(src, m.index)}`]; });
    });
    expect(links).toBeGreaterThan(10); // the pattern still finds the links we have
    expect(bad).toEqual([]);
  });
});
