import { useEffect, useMemo, useRef, useState } from 'react';
import { useDismissTop } from '../../hooks/use-esc-close';
import type { ArtifactViewProps } from './types';
import { inlineLocalAssets } from './html-inline-assets';
import { CenterLoading } from './BinaryContent';
import { HTML_PREVIEW_CSP, previewFrameProps, withPolicyMeta } from './html-preview-csp';
import { useWallFrame } from '../wall/use-wall-frame';
import { ErrorState } from '../ui/states';

// HtmlView — full-size interactive preview of an HTML file, fed as `srcDoc` (the app's page
// cannot frame a `file://` document). `allow-scripts` without `allow-same-origin` keeps the
// frame an opaque origin that cannot script the app.
//
// The file may be downloaded or written by an assistant that read something hostile, so the
// frame runs under html-preview-csp.ts (no fetch/XHR/beacon/form post); navigation is stopped
// in main (preview-frame-guard.ts).
//
// Relative assets cannot load from a srcDoc frame, so html-inline-assets.ts inlines them; a
// failed fetch leaves unstyled markup.

// Once someone clicks into the page, Escape goes to the sealed frame and the app cannot hear it. This script tells the
// app, unless the page used the key itself (preventDefault), so a game can keep Escape for pause.
const ESC_BRIDGE = '<script>addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented)parent.postMessage({ycHtmlPreviewEsc:1},"*")})</script>';
export function HtmlView({ content, absolutePath }: ArtifactViewProps) {
  const [doc, setDoc] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const dismissTop = useDismissTop();
  const dismissRef = useRef(dismissTop);
  dismissRef.current = dismissTop;
  // Only this frame's own message counts — another frame or window cannot close the viewer.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source && e.source === frameRef.current?.contentWindow && e.data?.ycHtmlPreviewEsc) dismissRef.current();
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    if (content === null) return;
    inlineLocalAssets(content, absolutePath, () => cancelled).then((processed) => {
      if (!cancelled) setDoc(processed);
    });
    return () => { cancelled = true; };
  }, [content, absolutePath]);

  // Built once per document, not per render.
  const framed = useMemo(() => (doc === null ? '' : withPolicyMeta(doc, HTML_PREVIEW_CSP) + ESC_BRIDGE), [doc]);
  // On the computer the preview is served from its own walled-off address (pages sharing task 19); elsewhere (a phone's browser,
  // the Android app) it stays the in-page `srcDoc` frame it has always been. Asked for only once the document is ready.
  const wall = useWallFrame('html-preview', content === null || doc === null ? null : framed);
  if (content === null || doc === null || wall.mode === 'opening') {
    return <CenterLoading what="page" />;
  }
  if (wall.mode === 'failed') return <ErrorState message={wall.message} onRetry={wall.retry} />;
  return (
    <iframe
      ref={frameRef}
      // WHY the policy attribute is dropped on the wall: it is an in-page frame's way of being held to a policy from outside. A
      // frame from its own address is held by that address's own headers (main/wall/wall-policy.ts), and Chromium refuses to load
      // a cross-origin frame that carries the attribute unless the answer opts in.
      {...(wall.mode === 'ready' ? { src: wall.url } : { srcDoc: framed, ...previewFrameProps(HTML_PREVIEW_CSP) })}
      sandbox="allow-scripts allow-popups allow-forms"
      className="w-full h-full border-0 bg-white"
      title="HTML preview"
    />
  );
}
