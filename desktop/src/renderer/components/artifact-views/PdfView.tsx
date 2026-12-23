import { useCallback, useEffect, useRef, useState } from 'react';
import { BinaryContent } from './BinaryContent';
import { UnreadableFile } from './UnreadableFile';
import * as pdfjs from 'pdfjs-dist';
// pdfjs ships an ESM-only worker (.mjs): import it with Vite's `?url` as a static asset;
// Vite cannot bundle it as a module.
// @ts-ignore — Vite ?url query suffix is not typed in this tsconfig (moduleResolution: node)
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl as string;
import type { ArtifactViewProps } from './types';
import { ZoomPill } from '../ui';
import { Loupe, ZOOM_RUNGS } from './zoom';
import { useEscClose } from '../../hooks/use-esc-close';
import { PdfPageNumber } from './PdfPageNumber';
import { useNarrowByRef } from '../../hooks/use-container-narrow';
import { onPdfPageRequest, takePdfPage } from './pdf-page-request';

/** The base render scale: 100% on the zoom pill. */
const BASE_SCALE = 1.5;

/** Chrome accepts an oversized canvas and paints nothing without throwing, so only a cap
 *  applied beforehand works. */
export const PDF_MAX_MEGAPIXELS = 16;
export const PDF_MAX_DIMENSION = 16384;

/** Largest scale this page can be drawn at, capped by area and by a single dimension. */
export function pdfScaleCeiling(pageW: number, pageH: number): number {
  if (!(pageW > 0) || !(pageH > 0)) return 1;
  const byArea = Math.sqrt((PDF_MAX_MEGAPIXELS * 1_000_000) / (pageW * pageH));
  const byDim = Math.min(PDF_MAX_DIMENSION / pageW, PDF_MAX_DIMENSION / pageH);
  return Math.max(1, Math.min(byArea, byDim));
}

export function PdfView({ absolutePath, artifactId, findBarOpen }: ArtifactViewProps) {
  // BinaryContent owns the byte read; PdfPages remounts per file.
  return (
    <BinaryContent absolutePath={absolutePath} noun="PDF">
      {(bytes) => <PdfPages bytes={bytes} absolutePath={absolutePath} artifactId={artifactId} findBarOpen={findBarOpen} />}
    </BinaryContent>
  );
}

function PdfPages({ bytes, absolutePath, artifactId, findBarOpen }: { bytes: Uint8Array; absolutePath: string; artifactId?: string; findBarOpen?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  // Too narrow for the page counter and zoom control side by side (the file list open beside the chat).
  const narrow = useNarrowByRef(rootRef, 290);
  // The page at the top of the view, and a page still waiting to be jumped to.
  const [current, setCurrent] = useState(1);
  const goalRef = useRef<number | null>(null);
  const sizedRef = useRef(new Set<number>());
  // Where the last jump left the view: the number stays on the page asked for until the person scrolls, even when
  // several short pages (slides) or the end of the file are in view.
  const landedRef = useRef<number | null>(null);
  // Held in a ref: `scale` in the loading effect's deps would re-parse the file on every zoom.
  const docRef = useRef<any>(null);
  const [numPages, setNumPages] = useState(0);
  // Raised per loaded document, so pages already on screen draw again from a changed file.
  const [version, setVersion] = useState(0);
  const [parseError, setParseError] = useState<{ name?: string; message: string } | null>(null);
  const [pageSize, setPageSize] = useState({ w: 0, h: 0 });

  // Multiplier on BASE_SCALE.
  const [zoom, setZoom] = useState(1);
  const [loupeOn, setLoupeOn] = useState(false);

  const canLoupe = typeof window !== 'undefined'
    && window.matchMedia?.('(any-hover: hover) and (any-pointer: fine)')?.matches === true;

  useEffect(() => {
    let cancelled = false;
    // Copy: pdfjs detaches the buffer it is handed.
    const loadingTask = pdfjs.getDocument({ data: bytes.slice() });
    loadingTask.promise.then(async (pdf: any) => {
      if (cancelled) { pdf.destroy?.(); return; }
      docRef.current = pdf;
      setNumPages(pdf.numPages);
      setVersion((v) => v + 1);
      setParseError(null);
      // The first page's size drives the ceiling, so "+" disables before a blank canvas.
      const first = await pdf.getPage(1);
      if (cancelled) return;
      const vp = first.getViewport({ scale: 1 });
      setPageSize({ w: vp.width, h: vp.height });
    }).catch((e: any) => {
      // Corrupt or encrypted PDFs reject here.
      if (!cancelled) setParseError({ name: e?.name, message: String(e?.message ?? e) });
    });
    return () => {
      cancelled = true;
      docRef.current = null; // no page may draw from a destroyed document
      // destroy() aborts an in-flight load and frees the worker transport of a finished one.
      loadingTask.destroy().catch(() => {});
    };
  }, [bytes]);

  const ceiling = pdfScaleCeiling(pageSize.w * BASE_SCALE, pageSize.h * BASE_SCALE);
  const rungs = ZOOM_RUNGS.filter((r) => r > 1 && r <= ceiling);
  const canZoomIn = zoom < (rungs.length ? rungs[rungs.length - 1] : 1) - 1e-6;
  const atSizeCeiling = pageSize.w > 0 && rungs.length > 0 && zoom >= rungs[rungs.length - 1] - 1e-6
    && (ZOOM_RUNGS.find((r) => r > zoom + 1e-6) ?? 0) > ceiling;

  const step = useCallback((dir: 1 | -1) => {
    setZoom((z) => {
      const stops = [1, ...rungs];
      if (dir === 1) return stops.find((s) => s > z + 1e-6) ?? stops[stops.length - 1];
      const below = stops.filter((s) => s < z - 1e-6);
      return below.length ? below[below.length - 1] : 1;
    });
  }, [rungs]);

  useEscClose(loupeOn, () => setLoupeOn(false));

  // A jump waits until every page above its target has its true size, or it would land short.
  const tryJump = useCallback(() => {
    const root = rootRef.current;
    const goal = goalRef.current;
    if (!root || !goal) return;
    const canvases = root.querySelectorAll('canvas');
    if (!canvases.length) return;
    const target = Math.min(goal, canvases.length);
    for (let i = 1; i <= target; i++) if (!sizedRef.current.has(i)) return;
    goalRef.current = null;
    root.scrollTop += canvases[target - 1].getBoundingClientRect().top - root.getBoundingClientRect().top - 8;
    landedRef.current = root.scrollTop;
    setCurrent(target);
  }, []);
  const jumpTo = useCallback((page: number) => { goalRef.current = page; tryJump(); }, [tryJump]);
  const onSized = useCallback((page: number) => { sizedRef.current.add(page); tryJump(); }, [tryJump]);

  // A citation's page, asked before the file opened or while it is already showing.
  useEffect(() => {
    if (!artifactId) return;
    const take = () => { const page = takePdfPage(artifactId); if (page) jumpTo(page); };
    take();
    return onPdfPageRequest(take);
  }, [artifactId, jumpTo]);

  // The page number follows the scroll: the first page still showing below the top third, or with half of itself on
  // screen when pages are shorter than that.
  const onScroll = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    if (landedRef.current !== null && Math.abs(root.scrollTop - landedRef.current) < 2) return;
    landedRef.current = null;
    const canvases = root.querySelectorAll('canvas');
    const box = root.getBoundingClientRect();
    let lo = 0;
    let hi = canvases.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = canvases[mid].getBoundingClientRect();
      if (r.bottom - box.top > Math.min(box.height / 3, r.height / 2)) hi = mid;
      else lo = mid + 1;
    }
    const atEnd = root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
    setCurrent(atEnd ? canvases.length : lo + 1);
  }, []);

  // One canvas per page, so the lens hit-tests them by rect (elementFromPoint is missing in jsdom).
  const resolveSource = useCallback((cx: number, cy: number) => {
    const root = rootRef.current;
    if (!root) return null;
    for (const el of Array.from(root.querySelectorAll('canvas'))) {
      const r = el.getBoundingClientRect();
      if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
        return { el: el as HTMLCanvasElement };
      }
    }
    return null;   // between pages — the lens hides itself
  }, []);

  if (parseError) {
    return parseError.name === 'PasswordException'
      ? <UnreadableFile absolutePath={absolutePath} message="This PDF is password-protected." />
      : <UnreadableFile absolutePath={absolutePath} message="Couldn’t open this PDF" unknownCause={parseError.message} />;
  }

  // The pill sits outside the scroller: inside it would scroll away, `fixed` would pin it to
  // the window.
  return (
    <div data-zoomable className="relative h-full">
      <div ref={rootRef} onScroll={onScroll} className="scroll-mask absolute inset-0 overflow-auto p-4">
        {Array.from({ length: numPages }, (_, i) => (
          <PdfPage key={i} doc={docRef} version={version} index={i + 1} scale={BASE_SCALE * zoom} fitWidth={zoom <= 1 + 1e-6} scroller={rootRef} onSized={onSized} />
        ))}
      </div>

      {numPages > 1 && <PdfPageNumber page={current} count={numPages} onJump={jumpTo} below={narrow && !findBarOpen} />}

      <ZoomPill
        // Same corner and find-bar dodge as the image viewer.
        className={findBarOpen ? 'absolute top-14 right-2' : 'absolute top-2 right-2'}
        percent={Math.round(zoom * 100)}
        canZoomIn={canZoomIn}
        canZoomOut={zoom > 1 + 1e-6}
        zoomInDisabledReason={atSizeCeiling ? 'This page can’t be drawn any larger' : undefined}
        onZoomIn={() => step(1)}
        onZoomOut={() => step(-1)}
        onReset={() => setZoom(1)}
        loupe={canLoupe ? { on: loupeOn, onToggle: () => setLoupeOn((v) => !v) } : null}
      />

      {loupeOn && <Loupe resolveSource={resolveSource} displayScale={zoom} clipTo={rootRef} />}
    </div>
  );
}

/** One page, owning its canvas and render task. The task must be cancelled before redrawing:
 *  pdf.js refuses two render() calls on one canvas. */
function PdfPage({ doc, version, index, scale, fitWidth, scroller, onSized }: {
  onSized: (page: number) => void;
  doc: React.MutableRefObject<any>;
  version: number;
  /** The scrolling list: a page draws only while it is within about a screen of what is shown. */
  scroller: React.RefObject<HTMLDivElement | null>;
  index: number;
  scale: number;
  /** At rest the page is capped to the pane width. Once zoomed the cap must come off, or "+"
   *  only sharpens at the same size. */
  fitWidth: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const taskRef = useRef<any>(null);
  // `failed` is set only by a real failure of the newest draw (a cancelled render is normal).
  const [failed, setFailed] = useState(false);
  // Pages draw only within about a screen of the view (hundreds at once freeze the window).
  // Each takes its size up front, so nothing jumps. No IntersectionObserver (old WebView,
  // tests): all draw.
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  const drawnRef = useRef<string>('');
  useEffect(() => {
    const el = canvasRef.current;
    if (typeof IntersectionObserver === 'undefined' || !el) return;
    // One batch can hold "gone" then "here"; only the newest is true.
    const io = new IntersectionObserver((es) => setNear(es[es.length - 1].isIntersecting), { root: scroller.current, rootMargin: '100% 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [scroller]);

  // A far page still takes its size at the current zoom (which clears an old drawing), so the
  // list keeps its true length.
  useEffect(() => {
    const want = `${version}|${scale}|${fitWidth}`;
    if (near || drawnRef.current === want) return;
    let cancelled = false;
    (async () => {
      const pdf = doc.current;
      const canvas = canvasRef.current;
      if (!pdf || !canvas) return;
      let page: any;
      try { page = await pdf.getPage(index); } catch { return; } // the drawing effect reports a page that fails to load
      if (cancelled) return;
      drawnRef.current = '';
      const viewport = page.getViewport({ scale });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.maxWidth = fitWidth ? '100%' : 'none';
      canvas.style.marginBottom = '8px';
      onSized(index);
    })();
    return () => { cancelled = true; };
  }, [doc, version, index, scale, fitWidth, near, onSized]);

  useEffect(() => {
    const want = `${version}|${scale}|${fitWidth}`;
    if (!near || drawnRef.current === want) return;
    let cancelled = false;
    (async () => {
      const pdf = doc.current;
      const canvas = canvasRef.current;
      if (!pdf || !canvas) return;
      // Cancel the previous render of this canvas first.
      taskRef.current?.cancel?.();
      let page: any;
      try { page = await pdf.getPage(index); }
      catch (e) { if (!cancelled) { console.warn(`[pdf] page ${index} failed to load:`, e); setFailed(true); onSized(index); } return; }
      if (cancelled) return;
      // Resizing clears the canvas, so nothing counts as drawn until this finishes.
      drawnRef.current = '';
      const viewport = page.getViewport({ scale });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.maxWidth = fitWidth ? '100%' : 'none';
      canvas.style.marginBottom = '8px';
      onSized(index);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      taskRef.current = page.render({ canvasContext: ctx, viewport, canvas });
      // A cancelled render rejects on every scale change; not an error.
      try { await taskRef.current.promise; if (!cancelled) { drawnRef.current = want; setFailed(false); } }
      catch (e) {
        // Anything but a cancel is a real draw failure.
        if (!cancelled && (e as { name?: string } | null)?.name !== 'RenderingCancelledException') { console.warn(`[pdf] page ${index} failed to draw:`, e); setFailed(true); }
      }
    })();
    return () => {
      cancelled = true;
      taskRef.current?.cancel?.();
    };
  }, [doc, version, index, scale, fitWidth, near, onSized]);

  return (
    <>
      <canvas ref={canvasRef} className={failed ? 'hidden' : undefined} />
      {failed && <div role="alert" className="text-xs text-fg-muted py-3 text-center">Couldn’t show page {index}.</div>}
    </>
  );
}
