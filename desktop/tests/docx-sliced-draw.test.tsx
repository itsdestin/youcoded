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
import { FileReloadContext } from '../src/renderer/components/artifact-views/useArtifactBytes';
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
  let reads = 0;
  (window as any).claude = { artifacts: { readBinary: async () => ({ ok: true, bytes: new Uint8Array(8).fill(reads++) }) } };
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const at = (changes: number) => (
    <FileReloadContext.Provider value={changes}><DocxView path="a.docx" absolutePath="/t/a.docx" content="" isEditable={false} /></FileReloadContext.Provider>
  );
  const view = render(at(0));
  const page = () => view.container.querySelector('.doc-html') as HTMLElement;
  await waitFor(() => expect(page()?.textContent).toContain('paragraph 0'));
  return { page, frames, fileChanged: () => view.rerender(at(1)) };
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

  it('a changed file keeps the old page up until the new one is whole, so the reader is not thrown to the top', async () => {
    converted.html = longDoc();
    const { page, frames, fileChanged } = await open();
    while (frames.length) act(() => frames.shift()!(0));
    converted.html = longDoc().replace('paragraph 0 ', 'paragraph zero ');
    fileChanged();
    await waitFor(() => expect(frames).toHaveLength(1));
    while (frames.length) {
      expect(page().textContent).toContain('paragraph 899');
      expect(page().textContent).not.toContain('paragraph zero');
      act(() => frames.shift()!(0));
    }
    expect(page().textContent).toContain('paragraph zero');
    expect(page().textContent).toContain('paragraph 899');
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
