// The phone's page drops any push it does not list, in silence: a download then never ends on screen, and a fixed
// sync problem stays red. Every Mesh push the page listens for must be listed or handled.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const shim = fs.readFileSync(path.join(__dirname, '../src/renderer/remote-shim.ts'), 'utf8');
const names = (re: RegExp, text: string) => [...text.matchAll(re)].map((m) => m[1]);

describe('the phone page hears the Mesh', () => {
  it('lists or handles every Mesh push it has a listener for', () => {
    const listened = names(/addListener\('(mesh:[a-z-]+)'/g, shim);
    const plain = names(/'(mesh:[a-z-]+)'/g, /const PLAIN_PUSHES[^\n]*\[([\s\S]*?)\n\]\);/.exec(shim)![1]);
    const handled = names(/case '(mesh:[a-z-]+)'/g, shim);
    expect(listened).toContain('mesh:fetch-project-event');
    expect(listened.filter((n) => !plain.includes(n) && !handled.includes(n))).toEqual([]);
  });
});
