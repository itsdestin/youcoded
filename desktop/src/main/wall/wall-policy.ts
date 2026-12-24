// wall-policy.ts — the per-kind rules of the walled-off address (pages sharing task 18, design 4.2).
//
// WHY the policy lives in main: the renderer says only WHICH kind of document it is framing. The Content-Security-Policy,
// the sandbox, the caps and the headers come from here, so a renderer bug (or a hostile page that somehow reached the
// bridge) cannot ask for a looser one (threat T13).
//
// WHY the sandbox is ALSO in the header: the frame element carries `sandbox="..."`, but a wall URL opened OUTSIDE the
// frame (pasted into a window) would otherwise run as `ycwall://<token>` with its own storage. A `sandbox` directive in
// the response's own policy gives it an opaque origin there too.
import type { WallKind } from '../../shared/wall-types';

export interface WallPolicy {
  /** The whole Content-Security-Policy header value, `sandbox` directive first. */
  csp: string;
  /** Extra headers every answer (200 and 404 alike) carries. */
  headers: Readonly<Record<string, string>>;
  /** Largest document accepted, in bytes. */
  maxBytes: number;
  /** Most documents one window may hold open at once. */
  maxLivePerOwner: number;
  /** How long a document may wait, never fetched, before it is dropped. After the first fetch it lives until closed. */
  unfetchedTtlMs: number;
  /** WHY true for both kinds (deviation from "one-shot", see the design's Changed-while-building): a page that calls
   *  `location.reload()` re-requests its own address; a one-shot token would turn that into a blank 404 where today it just
   *  redraws. The token is unguessable, never leaves the app window, and is revoked on close, so serving the same frame
   *  again while it is open adds nothing a replay could use. Flip to false to get strict one-shot. */
  refetchWhileOpen: boolean;
}

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  // Nothing a document shows needs the camera, microphone, location or the clipboard; denying them here is belt and braces
  // beside permission-policy.ts, which already refuses them for any frame that is not the app page or Office.
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), usb=(), serial=(), payment=()',
};

/** WHY this is the LOOSEST a page can be, not the exact one: the exact policy depends on the page's approved connections
 *  and is built by the renderer (page-theme.ts pageCsp) into the document's own <meta>. A frame obeys the intersection
 *  of the header and the meta, so this header can only ever add the outer wall (no network, no frames, no forms, no
 *  base) and the meta still narrows an ordinary page to "data: pictures only". */
export const PAGE_WALL_CSP = [
  'sandbox allow-scripts allow-forms',
  "default-src 'none'",
  "connect-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob: https:',
  'font-src data: https:',
  'media-src data: https:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "webrtc 'block'",
].join('; ');

/** The HTML preview's own policy (renderer/components/artifact-views/html-preview-csp.ts HTML_PREVIEW_CSP), as a header.
 *  WHY `frame-src https: blob:` and not that file's `https: data: blob:`: today the app's own page policy is inherited by the
 *  srcdoc frame and its frame-src has no `data:`, so a data: frame has never loaded in a preview. The wall frame no longer
 *  inherits, so the header says it outright and a data: frame stays refused. A test pins the two against drifting apart. */
export const HTML_PREVIEW_WALL_CSP = [
  'sandbox allow-scripts allow-popups allow-forms',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: https:",
  "style-src 'unsafe-inline' https:",
  'img-src data: blob: https: http:',
  'font-src data: https:',
  'media-src data: blob: https:',
  'connect-src data: blob:',
  'frame-src https: blob:',
  'worker-src blob:',
  "object-src 'none'",
  "form-action 'none'",
].join('; ');

const MB = 1024 * 1024;

export const WALL_POLICIES: Readonly<Record<WallKind, WallPolicy>> = {
  page: { csp: PAGE_WALL_CSP, headers: COMMON_HEADERS, maxBytes: 8 * MB, maxLivePerOwner: 32, unfetchedTtlMs: 5 * 60_000, refetchWhileOpen: true },
  'html-preview': { csp: HTML_PREVIEW_WALL_CSP, headers: COMMON_HEADERS, maxBytes: 8 * MB, maxLivePerOwner: 32, unfetchedTtlMs: 5 * 60_000, refetchWhileOpen: true },
};


/** WHY (review 3, finding 7): the per-owner cap (32 x 8 MB) bounds one window or phone, but several phones together could hold about a
 *  quarter of a gigabyte each in the computer's memory. This is the ceiling for everyone at once: 96 documents, 96 MB. */
export const WALL_TOTAL_LIMITS = { maxLive: 96, maxBytes: 96 * MB } as const;
