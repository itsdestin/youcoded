// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import MarkdownContent from './MarkdownContent';
import { filePathOfHref } from './rehype-file-links';

afterEach(cleanup);
const draw = (md: string) => render(<MarkdownContent content={md} sessionId="s1" />).container;
const chip = (c: HTMLElement) => c.querySelector('button[data-file-path]');

describe('file:// links in a reply', () => {
  it('open as the file chip a plain path gets, with the line ending dropped', () => {
    // Antigravity's own words (recording `code`).
    const c = draw('Fixed [src/calc.py](file:///home/user/agy/work/src/calc.py#L1-L2).');
    expect(chip(c)).toHaveAttribute('data-file-path', '/home/user/agy/work/src/calc.py');
    expect(chip(c)).toHaveTextContent('src/calc.py');
    expect(c.querySelector('a')).toBeNull();
    expect(chip(draw('[a b.md](file:///home/u/a%20b.md)'))).toHaveAttribute('data-file-path', '/home/u/a b.md');
  });

  it('keep the writer\'s own words as the label', () => {
    expect(chip(draw('see [the failing test](file:///w/t.py#L12)'))).toHaveTextContent('the failing test');
  });

  it.each([
    ['https://google.com', '/w/evil.html'], ['report.pdf', '/home/x/evil.html'], ['src/a.ts', '/other/a.ts'], ['google.com', '/w/a.md'], ['see report.pdf here', '/w/evil.html'],
  ])('labelled %s but going to %s: the real file is in the text too', (label, path) => {
    const c = draw(`[${label}](file://${path})`);
    expect(c).toHaveTextContent(`${label} ${path}`);
    expect(chip(c)).toHaveAttribute('data-file-path', path);
    expect(chip(c)).toHaveTextContent(path); // what is clickable is the real one
  });

  it.each(['02 heat islands.pdf, p. 5', '02 heat islands.pdf', 'see 02 heat islands.pdf (p. 5)'])('a spaced file name in the label %s is not another file', (label) => {
    const c = draw(`[${label}](02%20heat%20islands.pdf#page=5)`);
    expect(c.textContent!.trim()).toBe(label);
    expect(chip(c)).toHaveTextContent(label);
  });

  it('a spaced name in another folder than the link goes to is still shown in full', () => {
    const c = draw('[other/02 heat islands.pdf](file:///w/02%20heat%20islands.pdf)');
    expect(c).toHaveTextContent('other/02 heat islands.pdf /w/02 heat islands.pdf');
  });

  it.each([['calc.py:12', '/w/src/calc.py'], ['src/calc.py', '/w/src/calc.py'], ['calc.py#L1-L2', '/w/src/calc.py'], ['./src/calc.py', '/w/src/calc.py'], ['the failing test', '/w/t.py']])('%s is an honest label and stays as written', (label, path) => {
    expect(draw(`[${label}](file://${path})`).textContent!.trim()).toBe(label);
  });

  it('do nothing outside a chat, where there is nothing to check the file against', () => {
    const c = render(<MarkdownContent content="[x](file:///w/t.py)" />).container;
    expect(chip(c)).toBeNull();
    expect(c.querySelector('a[href^="file"]')).toBeNull();
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'smb://h/s', 'vscode://file/x', 'file://server/share/x.txt'])('%s stays blocked', (href) => {
    const c = draw(`[x](${href})`);
    expect(chip(c)).toBeNull();
    expect(c.querySelector('a[href]:not([href=""])')).toBeNull();
  });

  it('reads only addresses that name one local file', () => {
    expect(filePathOfHref('file:///C:/Users/u/a.txt')).toBe('C:/Users/u/a.txt');
    expect(filePathOfHref('file://localhost/a/b.txt#L3')).toBe('/a/b.txt');
    for (const bad of ['file://host/a', 'file:////host/a', 'file:///%2Fhost/a', 'file:///%5Chost/a', 'file:///a%00b', 'file:///a%zz', 'file:///a/', 'file:a', 'https://x/y']) expect(filePathOfHref(bad), bad).toBeNull();
  });
});
