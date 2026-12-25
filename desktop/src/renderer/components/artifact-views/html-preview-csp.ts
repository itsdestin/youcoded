// The Content-Security-Policy of every HTML preview frame (HtmlView and the card thumbnail).
//
// A previewed file can come from anywhere and can pull in project files
// (html-inline-assets.ts), so this closes the send-only doors: fetch/XHR/WebSocket/beacons,
// form posts, prefetch, plugins. Public https scripts, styles, images and frames still load so
// mockups look real; a page can thus still leak small text in an image URL (accepted, the data
// source is narrowed instead). A preview that fetches its own API data stops working.
//
// Applied twice: the iframe `csp` attribute (Chromium, not removable by the page) and a <meta>
// (Safari/Firefox ignore the attribute). The app's own policy is inherited too, so this can
// only narrow.

/** Full interactive preview: runs scripts, loads public assets, sends nothing. */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: https:",
  "style-src 'unsafe-inline' https:",
  "img-src data: blob: https: http:",
  "font-src data: https:",
  "media-src data: blob: https:",
  // data:/blob: never leave the computer (a game fetching its own embedded asset keeps working); everything else is closed.
  "connect-src data: blob:",
  "frame-src https: data: blob:",
  "worker-src blob:",
  "object-src 'none'",
  "form-action 'none'",
].join('; ');

/** Card thumbnail: scripts are already off (empty sandbox); keep the sight-only loads and nothing else. */
export const HTML_THUMBNAIL_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' https:",
  "img-src data: blob: https: http:",
  "font-src data: https:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
].join('; ');

/** Props for the <iframe>: spread them so React passes the (non-standard in TS) `csp` attribute through. */
export const previewFrameProps = (policy: string): Record<string, string> => ({ csp: policy });

/** The same policy as a <meta>, placed so it comes before the page's own markup without disturbing standards mode:
 *  after a leading doctype (a node before the doctype would flip the page to quirks mode and change how it draws). */
export function withPolicyMeta(html: string, policy: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy.replace(/"/g, '&quot;')}"><meta http-equiv="x-dns-prefetch-control" content="off">`;
  // Optional BOM, whitespace and comments may precede the doctype and are still "before the doctype" for the parser.
  const lead = leadingDoctypeEnd(html);
  if (lead >= 0) return html.slice(0, lead) + meta + html.slice(lead);
  return meta + html;
}

const DOCTYPE_AT = /<!doctype[^>]*>/iy; // sticky: only matches exactly at lastIndex, so it never scans ahead

/** Index just past a leading doctype (after any BOM, whitespace and comments), or -1.
 *  A single left-to-right walk, not a regex: the regex form backtracked exponentially on a
 *  run of "--><!--" and froze the preview. */
export function leadingDoctypeEnd(html: string): number {
  let pos = 0;
  for (;;) {
    if (pos >= html.length) return -1;
    if (/\s/.test(html[pos])) { pos++; continue; } // \s already includes the BOM (U+FEFF)
    if (html.startsWith('<!--', pos)) {
      const close = html.indexOf('-->', pos + 4);
      if (close < 0) return -1; // an unclosed comment swallows the rest of the page
      pos = close + 3;
      continue;
    }
    DOCTYPE_AT.lastIndex = pos;
    return DOCTYPE_AT.test(html) ? DOCTYPE_AT.lastIndex : -1;
  }
}
