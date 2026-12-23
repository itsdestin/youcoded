// A popup appended to <body> changes which element is "last child". With #root last (the built page), that cost an extra
// restyle inside the app for every hover hint and menu, so an empty element must stand between #root and the popups.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readSource } from './helpers/guard-scope';

describe('index.html', () => {
  it('keeps an element after #root, so #root never becomes or stops being the last child', () => {
    const html = readSource(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
    expect(html).toMatch(/<div id="boot"[^\n]*\n {2}<\/div>\n(\s*<!--[\s\S]*?-->\n)?\s*<div id="after-root" hidden><\/div>/);
  });
});
