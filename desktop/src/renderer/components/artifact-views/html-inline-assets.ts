// Inline an HTML artifact's RELATIVE local assets so the preview renders the
// way the page actually looks (Destin's review: an index.html referencing
// styles.css / game.js rendered unstyled and inert). srcDoc previews have no
// base URL and file:// subresources are refused, so relative refs can
// never load on their own — instead the sibling files are fetched through the
// guarded artifacts:read-binary IPC and inlined: stylesheets become <style>,
// scripts become inline <script>, images/fonts become data: URIs.
//
// Scope rules:
// - Only RELATIVE refs are touched (no scheme, no //, no leading /) — http(s)
//   and data: refs already work in the sandboxed iframe.
// - Fetch failures leave the original ref in place (same non-render as today).
// - readBinary is the fetch path on purpose: it carries the project-roots
//   allowlist + sensitive-path deny + 50MB cap, so an HTML file cannot be used
//   to lift files the binary viewers could not already read.
// - v1 limits: url(...) refs INSIDE fetched CSS are not chased, and at most
//   MAX_ASSETS refs are inlined (a runaway page degrades to partial styling,
//   not a hung preview).

import { isAndroid, isRemoteMode } from '../../platform';

const MAX_ASSETS = 40;
/** Files read at the same time on this computer, so their arrivals do not pile into one freeze (card #378). A phone or remote
 *  browser asks for all of them at once instead: there each round trip is slow, and waiting in fours would show the page later. */
const MAX_READS = 4;

// WHY a file-type check per kind of reference (2026-10-30 audit F1): the HTML file chooses the path, so `<link rel=stylesheet
// href="../../notes/secret.txt">` used to paste ANY readable text file into a <style> element where the page's own script could
// read it back. A stylesheet reference now inlines only a .css file, a script reference only script files; pictures and fonts
// were already limited by their extension tables.
const STYLESHEET_EXT = new Set(['css']);
const SCRIPT_EXT = new Set(['js', 'mjs', 'cjs']);
function hasExt(ref: string, allowed: Set<string>): boolean {
  const name = ref.split(/[?#]/)[0].split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && allowed.has(name.slice(dot + 1).toLowerCase());
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  svg: 'image/svg+xml',
};
const FONT_MIME: Record<string, string> = {
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};

function isRelativeRef(ref: string | null): ref is string {
  if (!ref) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return false; // http:, data:, mailto:…
  if (ref.startsWith('//') || ref.startsWith('/') || ref.startsWith('#')) return false;
  return true;
}

/** Resolve `ref` against the html file's directory, folding ./ and ../ . */
export function resolveRelativeRef(htmlAbsPath: string, ref: string): string {
  const fwd = htmlAbsPath.replace(/\\/g, '/');
  const baseDir = fwd.slice(0, fwd.lastIndexOf('/') + 1);
  let clean = ref.split(/[?#]/)[0]; // strip query/fragment for the disk path
  // WHY: HTML writes spaces/non-ASCII names percent-encoded (hero%20image.png) but the
  // file on disk has the real name; a browser decodes before loading, so we must too.
  try { clean = decodeURIComponent(clean); } catch { /* benign: a malformed escape is kept literally, exactly as before this fix */ }
  const parts = (baseDir + clean).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '.' || (p === '' && out.length > 0)) continue;
    if (p === '..') { out.pop(); continue; }
    out.push(p);
  }
  return out.join('/');
}

async function fetchBytes(absPath: string): Promise<Uint8Array | null> {
  try {
    // WHY raw (card #378): the file arrives as bytes instead of text the page has to decode letter by letter.
    const res = await (window.claude as any).artifacts?.readBinary?.(absPath, { raw: true });
    if (!res?.ok) return null;
    if (res.bytes instanceof Uint8Array) return res.bytes;
    if (typeof res.base64 !== 'string') return null; // an older host answers with text
    return Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** WHY FileReader (card #378): the browser does this conversion itself, in the background. The old letter-by-letter loop froze
 *  the app for ~11 s on a page with 120 MB of pictures. (A blob: link would avoid it, but the sealed preview frame cannot open one.) */
function toDataUri(bytes: Uint8Array, mime: string): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
  });
}

/**
 * Returns the HTML string with relative local assets inlined. Never throws —
 * any failure returns the input unchanged. `stopped` (the preview was closed or moved on) stops reading further files.
 */
export async function inlineLocalAssets(html: string, htmlAbsPath: string, stopped: () => boolean = () => false): Promise<string> {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let budget = MAX_ASSETS;
    const jobs: Array<() => Promise<void>> = [];
    // Each picture's text is put in AFTER the page is written out, in place of a short stand-in: writing the page out checks every
    // letter of every attribute, which alone froze the app for ~0.4 s at 120 MB. The random part keeps page text from matching.
    const mark = `yc-asset-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`;
    const uris: string[] = [];
    const take = () => (budget-- > 0);

    // <link rel="stylesheet" href> → <style>
    for (const link of Array.from(doc.querySelectorAll('link[rel~="stylesheet" i][href]'))) {
      const ref = link.getAttribute('href');
      if (!isRelativeRef(ref) || !hasExt(ref, STYLESHEET_EXT) || !take()) continue;
      jobs.push(async () => {
        const bytes = await fetchBytes(resolveRelativeRef(htmlAbsPath, ref));
        if (!bytes) return;
        const style = doc.createElement('style');
        style.textContent = decodeText(bytes);
        link.replaceWith(style);
      });
    }
    // <script src> → inline script (executes in the sandboxed opaque-origin
    // frame exactly as a remote script would — same trust boundary as today).
    for (const script of Array.from(doc.querySelectorAll('script[src]'))) {
      const ref = script.getAttribute('src');
      if (!isRelativeRef(ref) || !hasExt(ref, SCRIPT_EXT) || !take()) continue;
      jobs.push(async () => {
        const bytes = await fetchBytes(resolveRelativeRef(htmlAbsPath, ref));
        if (!bytes) return;
        script.removeAttribute('src');
        // WHY: script text is serialized raw; a literal "</script" inside the JS would end
        // the inline script early. "<\/script" means the same thing inside JS strings/regexes.
        script.textContent = decodeText(bytes).replace(/<\/(script)/gi, '<\\/$1');
      });
    }
    // <img src> / <source src|srcset(single)> / <link rel=icon> → data: URIs
    const imageish = [
      ...Array.from(doc.querySelectorAll('img[src]')),
      ...Array.from(doc.querySelectorAll('link[rel~="icon" i][href]')),
    ];
    for (const el of imageish) {
      const attr = el.tagName === 'LINK' ? 'href' : 'src';
      const ref = el.getAttribute(attr);
      if (!isRelativeRef(ref) || !take()) continue;
      const ext = ref.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? '';
      const mime = IMAGE_MIME[ext] ?? FONT_MIME[ext];
      if (!mime) continue;
      jobs.push(async () => {
        const bytes = await fetchBytes(resolveRelativeRef(htmlAbsPath, ref));
        const uri = bytes && await toDataUri(bytes, mime);
        if (uri) el.setAttribute(attr, `${mark}-${uris.push(uri) - 1}-`);
      });
    }

    if (jobs.length === 0) return html;
    let next = 0;
    const lane = async () => { while (next < jobs.length && !stopped()) await jobs[next++](); };
    await Promise.all(Array.from({ length: isRemoteMode() || isAndroid() ? jobs.length : MAX_READS }, lane));
    if (stopped()) return html;
    const doctype = /^\s*<!doctype/i.test(html) ? '<!DOCTYPE html>\n' : '';
    // A data: address made here holds only letters, digits and + / = : ; , so it needs no escaping inside the attribute.
    return doctype + doc.documentElement.outerHTML.replace(new RegExp(`${mark}-(\\d+)-`, 'g'), (_m, i) => uris[Number(i)]);
  } catch {
    return html;
  }
}
