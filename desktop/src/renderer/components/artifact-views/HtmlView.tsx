import { useEffect, useMemo, useState } from 'react';
import type { ArtifactViewProps } from './types';
import { inlineLocalAssets } from './html-inline-assets';
import { CenterLoading } from './BinaryContent';
import { HTML_PREVIEW_CSP, previewFrameProps, withPolicyMeta } from './html-preview-csp';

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
export function HtmlView({ content, absolutePath }: ArtifactViewProps) {
  const [doc, setDoc] = useState<string | null>(null);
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
  const framed = useMemo(() => (doc === null ? '' : withPolicyMeta(doc, HTML_PREVIEW_CSP)), [doc]);
  if (content === null || doc === null) {
    return <CenterLoading what="page" />;
  }
  return (
    <iframe
      srcDoc={framed}
      {...previewFrameProps(HTML_PREVIEW_CSP)}
      sandbox="allow-scripts allow-popups allow-forms"
      className="w-full h-full border-0 bg-white"
      title="HTML preview"
    />
  );
}
