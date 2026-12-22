// The main window is shown before its page paints; a different colour here is a flash on every launch.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8');

describe('window background', () => {
  it("is the loading screen's colour, and a buddy's clear background still wins", () => {
    const loading = /html \{ background: (#[0-9a-f]{6})/.exec(read('renderer/index.html'))![1];
    const win = read('main/app-window.ts');
    const own = win.indexOf(`backgroundColor: '${loading}'`);
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(win.indexOf('...buddyExtras,'));
  });
});
