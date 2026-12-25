// @vitest-environment jsdom
// An open picture, PDF, Word or Excel preview reads its own bytes, so it has to re-read them when the file changes.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act, waitFor } from '@testing-library/react';
import ExcelJS from 'exceljs';
import { ActiveArtifactView } from '../src/renderer/components/artifact-views/ActiveArtifactView';
import { FileReloadContext } from '../src/renderer/components/artifact-views/useArtifactBytes';

const parsed: number[] = [];
// The first byte says which "version" of the workbook this is.
vi.mock('../src/renderer/components/artifact-views/xlsx-parse-jobs', () => ({
  XlsxParseTimeoutError: class extends Error {},
  parseXlsx: (bytes: Uint8Array) => {
    parsed.push(bytes[0]);
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('First').getCell('A1').value = `one v${bytes[0]}`;
    wb.addWorksheet('Second').getCell('A1').value = `two v${bytes[0]}`;
    return { promise: Promise.resolve(wb.worksheets), cancel: () => {} };
  },
}));

const draws: number[] = [];
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(({ data }: { data: Uint8Array }) => {
    const version = data[0];
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
      render: () => { draws.push(version); return { promise: Promise.resolve(), cancel: () => {} }; },
    };
    return { promise: Promise.resolve({ numPages: 1, getPage: async () => page, destroy: async () => {} }), destroy: async () => {} };
  }),
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }));

let version = 1;
let changed: ((evt: any) => void) | null = null;
const readBinary = vi.fn();
let blobs = 0;

beforeEach(() => {
  version = 1; parsed.length = 0; draws.length = 0; blobs = 0;
  readBinary.mockReset().mockImplementation(async () => ({ ok: true, bytes: new Uint8Array([version, 2, 3]) }));
  (window as any).claude = {
    artifacts: { readBinary, get: vi.fn(), onChanged: (cb: any) => { changed = cb; return () => { changed = null; }; } },
  };
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  URL.createObjectURL = vi.fn(() => `blob:${++blobs}`);
  URL.revokeObjectURL = vi.fn();
  (HTMLCanvasElement.prototype as any).getContext = vi.fn(() => null);
});
afterEach(() => cleanup());

const fire = () => act(async () => { changed!({ projectRoot: '/p', artifactId: 'a1', kind: 'edit', by: 'external' }); });

const paneFor = (path: string) => (
  <ActiveArtifactView
    artifact={{ id: 'a1', kind: 'internal', path } as any}
    content={null} contentInfo={{ binary: true }} contentState={{ phase: 'ready' }}
    projectRoot="/p" projectId="p1" projectName="P" sessionId="s1" onContentChange={() => {}}
  />
);

describe('open previews follow the file', () => {
  it('a changed picture is read again, keeping the old one until the new bytes arrive', async () => {
    const { container } = render(paneFor('chart.png'));
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:1'));
    let answer: (v: any) => void = () => {};
    readBinary.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await fire();
    expect(readBinary).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:1');
    await act(async () => { answer({ ok: true, bytes: new Uint8Array([9]) }); });
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:2'));
  });

  it('an unchanged file is not redrawn', async () => {
    const { container } = render(paneFor('chart.png'));
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    await fire();
    await waitFor(() => expect(readBinary).toHaveBeenCalledTimes(2));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:1');
  });

  it('a spreadsheet stays on the sheet tab being read', async () => {
    const { XlsxView } = await import('../src/renderer/components/artifact-views/XlsxView');
    const view = (n: number) => (
      <FileReloadContext.Provider value={n}>
        <XlsxView {...({ path: 'b.xlsx', absolutePath: '/p/b.xlsx', content: null, isEditable: false } as any)} />
      </FileReloadContext.Provider>
    );
    const { rerender } = render(view(0));
    fireEvent.click(await screen.findByRole('button', { name: 'Second' }));
    await screen.findByText('two v1');
    version = 2;
    rerender(view(1));
    await screen.findByText('two v2');
    expect(screen.queryByText('one v2')).toBeNull();
  });

  it('a PDF page is drawn again from the new file', async () => {
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    (HTMLCanvasElement.prototype as any).getContext = vi.fn(() => ({}));
    const view = (n: number) => (
      <FileReloadContext.Provider value={n}>
        <PdfView {...({ path: 'a.pdf', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />
      </FileReloadContext.Provider>
    );
    const { rerender } = render(view(0));
    await waitFor(() => expect(draws).toContain(1));
    version = 2;
    rerender(view(1));
    await waitFor(() => expect(draws).toContain(2));
  });
});
