import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArtifactViewProps } from './types';
import { BinaryContent, CenterLoading } from './BinaryContent';
import { ZoomPill } from '../ui';
import { Loupe, pointInRect, useZoomPan } from './zoom';
import { useEscClose } from '../../hooks/use-esc-close';

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
};

/** Below this width the zoom pill (~144px with its inset) does not fit. Keep it low: with the
 *  file list open the frame is only ~240px, where a shrunken picture most needs zoom. */
const MIN_WIDTH_FOR_PILL = 150;

export function ImageView({ absolutePath, findBarOpen }: ArtifactViewProps) {
    // BinaryContent owns the byte read.
  return (
    <BinaryContent absolutePath={absolutePath} noun="image">
      {(bytes) => <ImageContent bytes={bytes} absolutePath={absolutePath} findBarOpen={findBarOpen} />}
    </BinaryContent>
  );
}

// All zoom state lives here: BinaryContent keys this child by path, so a new file opens at fit.
function ImageContent({ bytes, absolutePath, findBarOpen }:
  { bytes: Uint8Array; absolutePath: string; findBarOpen?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [loupeOn, setLoupeOn] = useState(false);

  const isSvg = absolutePath.toLowerCase().endsWith('.svg');
    // No hover, no lens. A media query, not a platform check (a remote desktop browser has a
    // cursor). `any-hover`, not `hover`: a touchscreen laptop's primary pointer may be the finger.
  const canLoupe = typeof window !== 'undefined'
    && window.matchMedia?.('(any-hover: hover) and (any-pointer: fine)')?.matches === true;

    // A blob: URL: the renderer origin cannot load <img src="file://…">.
  useEffect(() => {
    const ext = absolutePath.split('.').pop()?.toLowerCase() ?? '';
        // .buffer is the whole data (base64ToBytes allocates exactly); the cast satisfies BlobPart.
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: MIME[ext] ?? 'application/octet-stream' });
    const objUrl = URL.createObjectURL(blob);
    setUrl(objUrl);
    return () => URL.revokeObjectURL(objUrl);
  }, [bytes, absolutePath]);

    // The drawer resize writes --drawer-width without a React re-render, so observe the box.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [url]);

    // A viewBox-only SVG reports naturalWidth 300×150 whatever it draws: the ratio is right, the
    // size is not. This viewer sets explicit width/height (the lens needs CSS box == content box),
    // so recompute the size the browser's default sizing would have chosen.
  const content = (() => {
    if (!isSvg || !(natural.w > 0) || !(box.w > 0)) return natural;
    const up = Math.min(box.w / natural.w, box.h / natural.h);
    return { w: natural.w * up, h: natural.h * up };
  })();

  const zoom = useZoomPan({
    containerW: box.w, containerH: box.h, contentW: content.w, contentH: content.h,
  });

    // Escape goes through the app's dismissal stack (Android back uses it too), not a keydown.
  useEscClose(loupeOn, () => setLoupeOn(false));

    // Hit-test: answering everywhere would keep the lens over the pill, so it could not be
    // switched off.
  const resolveSource = useCallback((cx: number, cy: number) => {
    const el = imgRef.current;
    if (!el) return null;
    return pointInRect(cx, cy, el.getBoundingClientRect()) ? { el } : null;
  }, []);

  if (!url) return <CenterLoading what="image" />;

  return (
    <div
      data-zoomable
      className="relative h-full w-full overflow-hidden"
            // Claim touch gestures only when there is something to pan.
      style={{ touchAction: zoom.isFit ? undefined : 'none' }}
      {...zoom.bind}
    >
            {/* Inset frame for breathing room. This inner box is what gets measured: clientWidth
                includes padding, so measuring a padded box would over-report the space. */}
      <div ref={boxRef} className="absolute inset-4 overflow-hidden">
      <img
        ref={imgRef}
        src={url}
        alt=""
        draggable={false}
        onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        className="absolute left-1/2 top-1/2 max-w-none select-none"
        style={{
                      // Explicit size: the lens draws from this element, so CSS box must equal content box.
          width: content.w || undefined,
          height: content.h || undefined,
                      // Centre, then pan and scale. A transform creates no scroll extent, hence
                      // drag-to-pan and zoom-math's offset clamp.
          transform:
            `translate(-50%, -50%) translate(${zoom.offset.x}px, ${zoom.offset.y}px) scale(${zoom.scale})`,
          transformOrigin: 'center',
          cursor: zoom.isFit ? undefined : (zoom.dragging ? 'grabbing' : 'grab'),
        }}
      />
      </div>

            {/* Unmeasured (width 0) is not narrow, or the pill flashes in a frame late. */}
      {!(box.w > 0 && box.w < MIN_WIDTH_FOR_PILL) && (
        <ZoomPill
                    // Step out from under ContentFindBar, which opens in this corner.
          className={findBarOpen ? 'absolute top-14 right-2' : 'absolute top-2 right-2'}
          percent={zoom.percent}
          canZoomIn={zoom.canZoomIn}
          canZoomOut={zoom.canZoomOut}
          onZoomIn={zoom.zoomIn}
          onZoomOut={zoom.zoomOut}
          onReset={zoom.reset}
          loupe={canLoupe ? { on: loupeOn, onToggle: () => setLoupeOn((v) => !v) } : null}
        />
      )}

      {loupeOn && (
        <Loupe resolveSource={resolveSource} displayScale={zoom.scale} vector={isSvg} clipTo={boxRef} />
      )}
    </div>
  );
}
