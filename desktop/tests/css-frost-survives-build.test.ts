// Card #351: the production CSS minifier keeps only the LAST of `backdrop-filter` and its `-webkit-` twin when the
// plain one comes first, and Chromium ignores the prefixed one — so the whole rule did nothing in the built app.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../src/renderer');

describe('frosted-glass rules survive the production build', () => {
  it('never writes the -webkit- twin after the plain backdrop-filter', () => {
    const emptied: string[] = [];
    for (const name of readdirSync(root, { recursive: true }) as string[]) {
      if (!name.endsWith('.css')) continue;
      const css = readFileSync(join(root, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (/(?:^|[;\s])backdrop-filter\s*:[\s\S]*-webkit-backdrop-filter\s*:/.test(body)) {
          emptied.push(`${name}: ${selector.trim().replace(/\s+/g, ' ')}`);
        }
      }
    }
    expect(emptied).toEqual([]);
  });
});
