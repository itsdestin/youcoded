// @vitest-environment jsdom
// A long Word document is cleaned and drawn a run of blocks per frame. Pins: what ends up on the page is exactly
// what cleaning the whole document at once gives (so nothing skips the cleaner), and highlights wait for it.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor, act } from '@testing-library/react';

const converted = { html: '' };
vi.mock('../src/renderer/components/artifact-views/docx-convert-jobs', () => ({
  convertDocx: () => ({ promise: Promise.resolve(converted.html), cancel: () => {} }),
  DocxConvertTimeoutError: class extends Error {},
}));

import { DocxView } from '../src/renderer/components/artifact-views/DocxView';
import { sanitizeDocHtml, splitDocHtml } from '../src/renderer/components/artifact-views/sanitize-doc-html';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; });

const bad = '<p><a href="javascript:alert(1)">bad link</a><img src="x" onerror="alert(1)"></p><script>alert(1)</script>';
const paragraph = (i: number) => `<p>paragraph ${i} <strong>bold</strong> <a href="#n${i}">note</a> ${'words '.repeat(30)}</p>`;
const longDoc = () => {
  const blocks = Array.from({ length: 900 }, (_, i) => paragraph(i));
  blocks.splice(450, 0, bad, 'loose text', '<table><tr><td>cell</td></tr></table>');
  return blocks.join('') + bad;
};

async function open() {
  (window as any).claude = { artifacts: { readBinary: async () => ({ ok: true, bytes: new Uint8Array(8) }) } };
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const view = render(<DocxView path="a.docx" absolutePath="/t/a.docx" content="" isEditable={false} />);
  const page = () => view.container.querySelector('.doc-html') as HTMLElement;
  await waitFor(() => expect(page()?.textContent).toContain('paragraph 0'));
  return { page, frames };
}

describe('DocxView, a long document', () => {
  it('draws the first run at once, the rest a frame at a time, all through the cleaner', async () => {
    converted.html = longDoc();
    const runs = splitDocHtml(converted.html).length;
    expect(runs).toBeGreaterThan(2);
    const { page, frames } = await open();
    expect(page().textContent).not.toContain('paragraph 899');
    expect(page().hasAttribute('data-doc-loading')).toBe(true);
    let drawn = 0;
    while (frames.length) { act(() => frames.shift()!(0)); drawn++; }
    expect(drawn).toBeGreaterThanOrEqual(runs - 1);
    expect(page().hasAttribute('data-doc-loading')).toBe(false);
    const whole = document.createElement('div');
    whole.innerHTML = sanitizeDocHtml(converted.html);
    expect(page().querySelector(':scope > div')!.innerHTML).toBe(whole.innerHTML);
    expect(page().innerHTML).not.toMatch(/javascript:|onerror|<script/i);
  });

  it('a short document is one piece, drawn in one step', async () => {
    converted.html = paragraph(0) + bad;
    expect(splitDocHtml(converted.html)).toEqual([converted.html]);
    const { page, frames } = await open();
    expect(frames).toHaveLength(0);
    expect(page().hasAttribute('data-doc-loading')).toBe(false);
    expect(page().innerHTML).not.toMatch(/javascript:|onerror|<script/i);
  });
});
