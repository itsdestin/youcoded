// Card #135: one fixed amber vanishes on pale themes. Amber TEXT and icons use `text-warning-fg`, which each theme
// nudges until it can be read; amber fills and dots are not text and are left alone.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../src/renderer');

describe('warning text follows the theme', () => {
  it('has no fixed amber or yellow text class on a real screen', () => {
    const found: string[] = [];
    for (const name of readdirSync(root, { recursive: true }) as string[]) {
      const file = name.replace(/\\/g, '/');
      if (!file.endsWith('.tsx') || file.includes('.test.') || file.startsWith('dev/')) continue;
      readFileSync(join(root, file), 'utf8').split('\n').forEach((line, i) => {
        if (/(?<![\w-])text-(amber|yellow)-\d+/.test(line)) found.push(`${file}:${i + 1}`);
      });
    }
    expect(found).toEqual([]);
  });
});
