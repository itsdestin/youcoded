import { useEffect, type RefObject } from 'react';
import type { PagesBridge, VideoProfile } from '../../../shared/pages-types';
import { createPageSocketHub } from './page-socket-host';
import { createPageVideoHub, type VideoHostDeps } from './page-video-host';

/**
 * A running page frame's live sockets. A new document or a gone frame disposes the hub, closing
 * its sockets. `e.source` check: every sandboxed frame has origin 'null'.
 */
export function usePageSockets(
  frameRef: RefObject<HTMLIFrameElement | null>,
  pageId: string | null,
  active: boolean,
  docKey: string | null,
  bridge: () => PagesBridge | undefined,
  /** The approved device line's camera profile by connection id (step 1b). */
  profileOf?: (connection: string) => VideoProfile | undefined,
): void {
  useEffect(() => {
    if (!active || pageId === null) return;
    const hub = createPageSocketHub({
      pageId, bridge,
      post: (message) => { try { frameRef.current?.contentWindow?.postMessage(message, '*'); } catch { /* the frame went away */ } },
    });
    // Video for the same frame ends with the hub.
    const video = createPageVideoHub({
      pageId, frame: hub.frame, bridge, profileOf,
      // Test stand-ins only.
      deps: bridge()?.videoPlayback as Partial<VideoHostDeps> | undefined,
      // The video hub needs to know the frame is gone, to close what it was about to hand over.
      post: (message, transfer) => {
        const w = frameRef.current?.contentWindow;
        if (!w) return false;
        try { w.postMessage(message, '*', transfer); return true; } catch { return false; }
      },
    });
    const onMessage = (e: MessageEvent) => {
      if (!e.source || e.source !== frameRef.current?.contentWindow) return;
      const d = e.data as { type?: unknown } | null;
      if (d && typeof d === 'object' && !hub.handleFrameMessage(d)) video.handleFrameMessage(d);
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); hub.dispose(); video.dispose(); };
    // `bridge` and `frameRef` are stable for the life of the host.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, pageId, docKey]);
}
