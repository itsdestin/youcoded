import { useEffect, useMemo, useRef, useState } from 'react';
import { useDismissTop } from '../../hooks/use-esc-close';
import type { ArtifactViewProps } from './types';
import { inlineLocalAssets } from './html-inline-assets';
import { CenterLoading } from './BinaryContent';
import { HTML_PREVIEW_CSP, previewFrameProps, withPolicyMeta } from './html-preview-csp';

// HtmlView — full-size interactive preview of an HTML artifact.
//
// Renders the file's content inline via `srcDoc` (a `file://` document cannot be
// framed from the app's page, so we feed the already-read HTML string the same
// way the card thumbnail does). `allow-scripts` lets self-contained mockups
// (incl. Tailwind-CDN pages) render and run; we omit `allow-same-origin` so the
// frame stays an opaque origin and can't script the app.
//
// WHY the policy (2026-10-30 audit F1/F8): the file is NOT always the user's own — it may be downloaded, cloned, or written by an
// assistant that read something hostile. So the frame runs under html-preview-csp.ts: scripts and public CDNs still work, but it
// cannot fetch/XHR/beacon, post a form, or prefetch. Navigation of the frame itself is stopped in main (frame-navigation-guard.ts).
//
// Relative local assets (sibling styles.css / game.js / images) can never load
// from a srcDoc frame — no base URL, and file:// subresources are refused —
// so they are INLINED first via html-inline-assets.ts (guarded read-binary
// IPC). A page whose assets fail to fetch degrades to the old behavior:
// unstyled markup, not a broken pane.
// WHY (found 2026-10-30 by using the real app): once a person clicked into a previewed page, Escape went to the page,
// not to the app, so the viewer would not close. The frame is sealed off (opaque origin), so the app cannot listen from
// outside; this tiny script, added to the page inside the frame, tells the app when Escape was pressed and the page
// itself did not use it (preventDefault) — a game that uses Escape to pause keeps it.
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
    inlineLocalAssets(content, absolutePath).then((processed) => {
      if (!cancelled) setDoc(processed);
    });
    return () => { cancelled = true; };
  }, [content, absolutePath]);

  // Built once per document, not per render.
  const framed = useMemo(() => (doc === null ? '' : withPolicyMeta(doc, HTML_PREVIEW_CSP) + ESC_BRIDGE), [doc]);
  if (content === null || doc === null) {
    // WHY CenterLoading, not a bare "Loading…": the shared LoadingState names what is loading
    // (guide "File viewers" known deviation, 2026-10-13).
    return <CenterLoading what="page" />;
  }
  return (
    <iframe
      ref={frameRef}
      srcDoc={framed}
      {...previewFrameProps(HTML_PREVIEW_CSP)}
      sandbox="allow-scripts allow-popups allow-forms"
      className="w-full h-full border-0 bg-white"
      title="HTML preview"
    />
  );
}
