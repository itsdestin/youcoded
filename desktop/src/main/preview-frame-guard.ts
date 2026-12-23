// Keeps the app's document frames (HTML preview, Pages) from navigating THEMSELVES away: a remote page inside the app's chrome
// could pose as the app. CSP cannot stop self-navigation, so main does.
// Left alone on purpose: srcdoc/blank first loads, `office:` frames (own guard), #fragments, the dev server, and nested frames.
import type { FrameNavigation } from './office/office-frame-guard';

export interface PreviewGuardFrame {
  readonly frameTreeNodeId: number;
  readonly parent: PreviewGuardFrame | null;
}

const SCHEMES_THAT_LEAVE = /^(https?|ftp|file|data):/i;

function safe<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

/** True when this navigation must be cancelled. `mainFrameId` is the app page's frameTreeNodeId. */
export function blocksPreviewFrameNavigation(
  nav: Pick<FrameNavigation, 'url' | 'isMainFrame'> & { isSameDocument?: boolean; frame: PreviewGuardFrame | null },
  mainFrameId: number,
  devServerUrl: string,
): boolean {
  if (nav.isMainFrame || nav.isSameDocument) return false;
  if (!SCHEMES_THAT_LEAVE.test(nav.url.trim())) return false;                    // srcdoc, blank, office:, blob: stay
  if (devServerUrl && (nav.url === devServerUrl || nav.url.startsWith(`${devServerUrl}/`) || nav.url.startsWith(`${devServerUrl}?`))) return false;
  const parentId = safe(() => nav.frame?.parent?.frameTreeNodeId ?? -1, -1);
  return parentId === mainFrameId;                                              // only the frame directly under the app page
}

/** Wires the guard to one window. */
export function sealPreviewFrames(
  contents: {
    mainFrame: { frameTreeNodeId: number };
    on(event: 'will-frame-navigate', listener: (e: any) => void): unknown;
  },
  devServerUrl: string,
): void {
  contents.on('will-frame-navigate', (e) => {
    const mainId = safe(() => contents.mainFrame.frameTreeNodeId, -2);
    if (blocksPreviewFrameNavigation(e, mainId, devServerUrl)) {
      e.preventDefault();
      console.warn(`[preview] blocked a document frame from navigating away (${String(e.url).slice(0, 80)})`);
    }
  });
}
