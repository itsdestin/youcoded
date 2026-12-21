// @vitest-environment jsdom
// The PDF viewer draws only the pages near the view; every page still takes its size so the list keeps its length.
// pdf.js is mocked as in pdf-page-failure.test.tsx; IntersectionObserver is stubbed so only the first two pages are "near".
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const PAGES = 300;
const renders: Array<ReturnType<typeof vi.fn>> = [];
const page = (n: number) => {
  const r = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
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
});
