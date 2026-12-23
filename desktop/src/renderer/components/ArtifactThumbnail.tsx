// ArtifactThumbnail — mini preview for an artifact card. Images go through
// thumbnails/image-thumbs.ts, not file:// (blocked from the renderer's origin);
// markdown is rendered, never shown raw; HTML runs in an empty-sandbox iframe.
// All fetching waits for an IntersectionObserver, so hundreds of cards don't
// read at once.
import { useEffect, useMemo, useRef, useState } from 'react';
import { thumbLoader } from './thumbnails/image-thumbs';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { MarkdownHeadPreview } from './HeadPreview';
import { HTML_THUMBNAIL_CSP, previewFrameProps, withPolicyMeta } from './artifact-views/html-preview-csp';

interface Props {
  artifact: ArtifactRecord;
  projectPath: string;
  className?: string;
  // Background utility for the thumbnail container. Defaults to bg-inset (the
  // Project View grid look). The tool-call preview card passes bg-canvas so the
  // thumbnail reads as recessed inside the raised bg-inset card.
  bgClass?: string;
  /** Draw the plain file-type tile and read nothing. WHY: a chat another device runs names THAT device's files; this device's disk must not be read for them (a same-named local file would be shown in its place). */
  skipRead?: boolean;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);
const MARKDOWN_EXTS = new Set(['md', 'markdown']);
const TEXT_EXTS = new Set(['txt', 'rtf']);
const HTML_EXTS = new Set(['html', 'htm']);

type Kind = 'image' | 'markdown' | 'text' | 'html' | 'fallback';

function getExt(p: string): string {
  const filename = p.split(/[\\/]/).pop() ?? '';
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

// Uses the project path's separator so Windows paths don't mix slashes.
function joinPath(projectPath: string, relPath: string): string {
  if (!projectPath) return relPath;
  const sep = projectPath.includes('\\') ? '\\' : '/';
  const cleanProject = projectPath.replace(/[\\/]+$/, '');
  const cleanRel = relPath.replace(/^[\\/]+/, '');
  return `${cleanProject}${sep}${cleanRel}`;
}

// Chromium sniffs image bytes, but svg needs its real type.
function imageMime(ext: string): string {
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'ico') return 'image/x-icon';
  return `image/${ext}`;
}

export function ArtifactThumbnail({ artifact, projectPath, className = '', bgClass = 'bg-inset', skipRead = false }: Props) {
  const ext = getExt(artifact.path);
  const kind: Kind = useMemo(() => {
    if (skipRead) return 'fallback';
    if (IMAGE_EXTS.has(ext)) return 'image';
    if (MARKDOWN_EXTS.has(ext)) return 'markdown';
    if (TEXT_EXTS.has(ext)) return 'text';
    if (HTML_EXTS.has(ext)) return 'html';
    return 'fallback';
  }, [ext, skipRead]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  // Built once per text, not per render.
  const htmlSrcDoc = useMemo(() => (kind === 'html' && content !== null ? withPolicyMeta(content, HTML_THUMBNAIL_CSP) : ''), [kind, content]);
  const [imgFailed, setImgFailed] = useState(false);
  // blob: URL for image thumbnails (read-binary → Blob). Revoked on change/unmount.
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  // Measured container size, used to scale the HTML iframe preview down so the
  // whole page (rendered at a desktop logical width) fits the small card.
  const [boxSize, setBoxSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const absolutePath = artifact.kind === 'internal'
    ? joinPath(projectPath, artifact.path)
    : artifact.absolutePath;

  // Fetch only once the card is near view.
  useEffect(() => {
    if (kind === 'fallback') return;
    const node = containerRef.current;
    if (!node) return;
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: '100px' }, // pre-fetch 100px before visible — feels instant on scroll
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [kind]);

  // The shared loader makes small previews off the main thread, limits reads and
  // caches them (decoding full pictures here froze the pane). It owns the blob
  // URLs, so a card never revokes one. Failure falls back to the letter glyph.
  useEffect(() => {
    if (kind !== 'image' || !inView || !absolutePath) return;
    let cancelled = false;
    // Abort: if no card still waits, the picture is not read.
    const gone = new AbortController();
    thumbLoader().load(absolutePath, ext, imageMime(ext), artifact.lastModified ?? '', gone.signal)
      .then((url) => {
        if (cancelled) return;
        if (url) setImgUrl(url); else setImgFailed(true);
      });
    return () => {
      cancelled = true;
      gone.abort();
      setImgUrl(null);
      setImgFailed(false);
    };
  }, [kind, inView, absolutePath, ext, artifact.lastModified]);

  // Refetch when lastModified changes.
  useEffect(() => {
    if (!inView || (kind !== 'text' && kind !== 'markdown' && kind !== 'html')) return;
    let cancelled = false;
    window.claude.artifacts.get(projectPath, artifact.id)
      .then((res: any) => {
        if (cancelled) return;
        // Over-cap files return a multi-MB prefix: slice before it lands in state.
        // Only real text: '' would draw an empty square instead of the letters.
        if (res && res.ok && typeof res.content === 'string') setContent(res.content.slice(0, 2000));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [inView, kind, projectPath, artifact.id, artifact.lastModified]);

  // Measured so the HTML preview can render at desktop width and scale to fit.
  useEffect(() => {
    if (kind !== 'html') return;
    const node = containerRef.current;
    if (!node) return;
    // A hidden tab measures 0x0; keep the last size.
    const measure = () => {
      const w = node.clientWidth;
      const h = node.clientHeight;
      if (w === 0 && h === 0) return;
      setBoxSize({ w, h });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => ro.disconnect();
  }, [kind]);

  // Render the HTML page at this logical width, then scale down to the card.
  const HTML_DESIGN_WIDTH = 1100;
  const htmlScale = boxSize.w > 0 ? boxSize.w / HTML_DESIGN_WIDTH : 0.16;

  const showFallbackGlyph =
    kind === 'fallback' ||
    (kind === 'image' && (imgFailed || !absolutePath)) ||
    ((kind === 'text' || kind === 'markdown' || kind === 'html') && content === null);

  return (
    <div
      ref={containerRef}
      className={`relative flex items-center justify-center ${bgClass} overflow-hidden ${className}`}
    >
      {showFallbackGlyph && (
        <span className="text-2xl font-mono text-fg-muted">{ext ? ext.toUpperCase() : '—'}</span>
      )}

      {kind === 'image' && imgUrl && !imgFailed && (
        <img
          src={imgUrl}
          alt=""
          decoding="async"
          className="w-full h-full object-cover"
          onError={() => setImgFailed(true)}
        />
      )}

      {kind === 'markdown' && content !== null && (
        // Rendered, not raw.
        <div className="absolute inset-0">
          <MarkdownHeadPreview text={content.slice(0, 600)} />
        </div>
      )}

      {kind === 'text' && content !== null && (
        <pre className="absolute inset-0 m-0 p-2 text-4xs leading-tight font-mono text-fg-2 overflow-hidden whitespace-pre-wrap break-words">
          {content.split('\n').slice(0, 8).join('\n')}
        </pre>
      )}

      {kind === 'html' && content !== null && (
        // Empty sandbox blocks scripts; pointer-events none keeps the card clickable.
        <iframe
          // The policy also stops the card from sending anything out (html-preview-csp.ts).
          srcDoc={htmlSrcDoc}
          {...previewFrameProps(HTML_THUMBNAIL_CSP)}
          sandbox=""
          loading="lazy"
          title=""
          className="absolute top-0 left-0 border-0 pointer-events-none bg-white origin-top-left"
          style={{
            width: HTML_DESIGN_WIDTH,
            // Height in logical px that, once scaled, fills the box exactly.
            height: boxSize.h > 0 ? boxSize.h / htmlScale : HTML_DESIGN_WIDTH,
            transform: `scale(${htmlScale})`,
          }}
        />
      )}
    </div>
  );
}
