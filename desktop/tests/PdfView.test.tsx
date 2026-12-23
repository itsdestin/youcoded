// @vitest-environment jsdom
// The PDF viewer draws only the pages near the view; every page still takes its size so the list keeps its length.
// pdf.js is mocked as in pdf-page-failure.test.tsx; IntersectionObserver is stubbed so only the first two pages are "near".
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react';

let PAGES = 300;
const renders: Array<ReturnType<typeof vi.fn>> = [];
/** How a draw ends; a test can make draws hang (never finish) to zoom mid-draw. */
let drawEnds: () => Promise<void> = () => Promise.resolve();
const page = (n: number) => {
  const r = renders[n] ?? vi.fn(() => ({ promise: drawEnds(), cancel: vi.fn() }));
  renders[n] = r;
  return { pageNumber: n, getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render: r };
};
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({ numPages: PAGES, getPage: async (n: number) => page(n), destroy: async () => {} }),
    destroy: async () => {},
  })),
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }));

let observed = 0;
class NearFirstTwo {
  constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
  observe() { const near = observed++ < 2; queueMicrotask(() => this.cb([{ isIntersecting: near }])); }
  disconnect() {}
}

beforeEach(() => {
  observed = 0;
  PAGES = 300;
  drawEnds = () => Promise.resolve();
  renders.length = 0;
  (globalThis as any).IntersectionObserver = NearFirstTwo;
  (HTMLCanvasElement.prototype as any).getContext = vi.fn(() => ({}));
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true });
  (window as any).claude = { artifacts: { readBinary: vi.fn(async () => ({ ok: true, base64: 'AAAA' })) } };
});
afterEach(() => { cleanup(); delete (globalThis as any).IntersectionObserver; vi.restoreAllMocks(); });

describe('PdfView', () => {
  it('draws only the pages near the view of a long PDF, while every page takes its full size', async () => {
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    const { container } = render(<PdfView {...({ path: 'a.pdf', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />);
    await vi.waitFor(() => expect(container.querySelectorAll('canvas')).toHaveLength(PAGES));
    await vi.waitFor(() => expect([...container.querySelectorAll('canvas')].every((c) => (c as HTMLCanvasElement).height === 1200)).toBe(true));
    const drawnCount = () => renders.filter((r) => r && r.mock.calls.length > 0).length;
    await vi.waitFor(() => expect(drawnCount()).toBeGreaterThan(0));
    // settle: a negative assertion — give any wrongly-started draws time to land before counting.
    await new Promise<void>((r) => setTimeout(r, 50));
    const drawn = drawnCount();
    expect(drawn).toBeLessThanOrEqual(2);
  });

  it('a quick zoom in and back redraws a page whose zoomed draw was cut short', async () => {
    PAGES = 1;
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    render(<PdfView {...({ path: 'a.pdf', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />);
    await vi.waitFor(() => expect(renders[1]?.mock.calls.length).toBe(1));
    drawEnds = () => new Promise<void>(() => {}); // the zoomed draw never finishes before the zoom back
    fireEvent.click(await screen.findByRole('button', { name: /zoom in/i }));
    await vi.waitFor(() => expect(renders[1].mock.calls.length).toBe(2));
    drawEnds = () => Promise.resolve();
    fireEvent.click(screen.getByRole('button', { name: /zoom out/i }));
    await vi.waitFor(() => expect(renders[1].mock.calls.length).toBe(3));
  });
});

describe('PdfView visibility', () => {
  it('draws a page from the newest entry when the watcher delivers a batch', async () => {
    PAGES = 1;
    (globalThis as any).IntersectionObserver = class {
      constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
      observe() { queueMicrotask(() => this.cb([{ isIntersecting: false }, { isIntersecting: true }])); }
      disconnect() {}
    };
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    render(<PdfView {...({ path: 'a.pdf', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />);
    await vi.waitFor(() => expect(renders[1]?.mock.calls.length).toBe(1));
  });
});

describe('PdfView page number in a narrow pane', () => {
  // 336 is a 390px phone, where the two fit side by side.
  it.each([[270, true], [336, false], [600, false]])('%ipx wide: counter below the zoom control %s', async (width, below) => {
    PAGES = 8;
    delete (globalThis as any).IntersectionObserver;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: (e: any[]) => void) {}
      observe() { this.cb([{ contentRect: { width } }]); }
      unobserve() {}
      disconnect() {}
    });
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    render(<PdfView {...({ path: 'a.pdf', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />);
    const counter = (await screen.findByText('of 8')).parentElement!;
    // styling-hook: jsdom has no layout; this is the only handle on the counter moving below the bar
    await vi.waitFor(() => expect(counter.classList.contains('top-12')).toBe(below));
    vi.unstubAllGlobals();
  });
});

describe('PdfView page number', () => {
  it('shows "of N", and jumps to the page a citation asked for', async () => {
    PAGES = 12;
    delete (globalThis as any).IntersectionObserver;
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    const { requestPdfPage } = await import('../src/renderer/components/artifact-views/pdf-page-request');
    requestPdfPage('cited', 3);
    render(<PdfView {...({ path: 'a.pdf', artifactId: 'cited', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />);
    await screen.findByText('of 12');
    await vi.waitFor(() => expect(screen.getByLabelText('Page number')).toHaveValue('3'));
    // Typing a number and Enter jumps too.
    fireEvent.change(screen.getByLabelText('Page number'), { target: { value: '9' } });
    fireEvent.keyDown(screen.getByLabelText('Page number'), { key: 'Enter' });
    await vi.waitFor(() => expect(screen.getByLabelText('Page number')).toHaveValue('9'));
  });

  it('Escape in the box leaves the box, not the file', async () => {
    PAGES = 12;
    delete (globalThis as any).IntersectionObserver;
    const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
    const { EscCloseProvider, useEscClose } = await import('../src/renderer/hooks/use-esc-close');
    const closed = vi.fn();
    const Viewer = () => { useEscClose(true, closed); return <PdfView {...({ path: 'a.pdf', artifactId: 'e', absolutePath: '/p/a.pdf', content: null, isEditable: false } as any)} />; };
    render(<EscCloseProvider><Viewer /></EscCloseProvider>);
    const box = await screen.findByLabelText('Page number');
    act(() => box.focus());
    fireEvent.change(box, { target: { value: '7' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(closed).not.toHaveBeenCalled();
    expect(box).toHaveValue('1');
    expect(document.activeElement).not.toBe(box);
  });
});
