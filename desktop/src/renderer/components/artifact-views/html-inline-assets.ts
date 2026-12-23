// Inline an HTML file's RELATIVE assets for the srcDoc preview, which has no base URL:
// stylesheets → <style>, scripts → inline <script>, images/fonts → data: URIs.
// - Only relative refs; http(s) and data: already work. A failed fetch leaves the ref.
// - Fetched with artifacts:read-binary for its allowlist, deny list and size cap, so a page
//   cannot lift files the viewers could not read.
// - In a fetched stylesheet, url(...) pictures and fonts are inlined too, found from the
//   stylesheet's folder; @import is not followed. At most MAX_ASSETS files in all.

import { isAndroid, isRemoteMode } from '../../platform';

const MAX_ASSETS = 40;
/** Files read at once on this computer, so arrivals do not pile into one freeze. A phone or
 *  remote browser asks for all at once: round trips there are slow. */
const MAX_READS = 4;

// The HTML chooses the path, so each reference kind accepts only its own file types: a
// stylesheet link to a .txt would otherwise paste it where the page's script can read it.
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

/** Every later url() of one file writes the whole file into the page again (a sprite sheet named by a hundred
 *  rules), so past this many characters later uses stay as written. */
const MAX_REPEAT_CHARS = 8_000_000;
const extOfRef = (ref: string) => ref.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? '';
/** url(x), url('x') or url("x") in a stylesheet. */
const CSS_URL = /url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^"'()\s]+))\s*\)/gi;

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
  // HTML percent-encodes names with spaces; a browser decodes before loading, so we must too.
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
    // raw: bytes, not text the page has to decode letter by letter.
    const res = await window.claude.artifacts?.readBinary?.(absPath, { raw: true });
    if (!res?.ok) return null;
    if (res.bytes instanceof Uint8Array) return res.bytes;
    if (typeof res.base64 !== 'string') return null; // an older host answers with text
    return Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** FileReader converts in the background (a JS loop froze the app on large pictures). A blob:
 *  link cannot be used: the sealed preview frame cannot open one. */
function toDataUri(bytes: Uint8Array, mime: string): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
  });
}

/**
 * Returns the HTML with relative assets inlined. Never throws: failure returns the input.
 * `stopped` (preview closed) stops further reads.
 */
export async function inlineLocalAssets(html: string, htmlAbsPath: string, stopped: () => boolean = () => false): Promise<string> {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let budget = MAX_ASSETS;
    const jobs: Array<() => Promise<void>> = [];
    // Picture data goes in AFTER serialising, over a random stand-in: serialising checks every
    // letter of every attribute, which froze the app on large pages.
    const mark = `yc-asset-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`;
    const uris: string[] = [];
    const take = () => (budget-- > 0);
    const standIn = (uri: string) => `${mark}-${uris.push(uri) - 1}-`;
    const sheets: Array<{ style: HTMLStyleElement; css: string; path: string }> = [];

    // <link rel="stylesheet" href> → <style>
    for (const link of Array.from(doc.querySelectorAll('link[rel~="stylesheet" i][href]'))) {
      const ref = link.getAttribute('href');
      if (!isRelativeRef(ref) || !hasExt(ref, STYLESHEET_EXT) || !take()) continue;
      jobs.push(async () => {
        const path = resolveRelativeRef(htmlAbsPath, ref);
        const bytes = await fetchBytes(path);
        if (!bytes) return;
        const style = doc.createElement('style');
        style.textContent = decodeText(bytes);
        link.replaceWith(style);
        sheets.push({ style, css: style.textContent, path });
      });
    }
    // <script src> → inline script (same sandbox trust as a remote script).
    for (const script of Array.from(doc.querySelectorAll('script[src]'))) {
      const ref = script.getAttribute('src');
      if (!isRelativeRef(ref) || !hasExt(ref, SCRIPT_EXT) || !take()) continue;
      jobs.push(async () => {
        const bytes = await fetchBytes(resolveRelativeRef(htmlAbsPath, ref));
        if (!bytes) return;
        script.removeAttribute('src');
        // A literal "</script" would end the inline script early; "<\/script" means the same in JS.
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
      const ext = extOfRef(ref);
      const mime = IMAGE_MIME[ext] ?? FONT_MIME[ext];
      if (!mime) continue;
      jobs.push(async () => {
        const bytes = await fetchBytes(resolveRelativeRef(htmlAbsPath, ref));
        const uri = bytes && await toDataUri(bytes, mime);
        if (uri) el.setAttribute(attr, standIn(uri));
      });
    }

    if (jobs.length === 0) return html;
    const run = async (list: Array<() => Promise<void>>) => {
      let next = 0;
      const lane = async () => { while (next < list.length && !stopped()) await list[next++](); };
      await Promise.all(Array.from({ length: isRemoteMode() || isAndroid() ? list.length : MAX_READS }, lane));
    };
    await run(jobs);

    // Pictures and fonts the stylesheets name, known only now that they are read. Each file once.
    const inCss = new Map<string, { standIn: string; size: number; used?: boolean }>(); // by file path
    const cssJobs: Array<() => Promise<void>> = [];
    const wanted = new Set<string>();
    /** The disk path and type behind one url(), or null when it is left as written. */
    const target = (sheetPath: string, ref: string) => {
      const mime = IMAGE_MIME[extOfRef(ref)] ?? FONT_MIME[extOfRef(ref)];
      return mime && isRelativeRef(ref) ? { path: resolveRelativeRef(sheetPath, ref), mime } : null;
    };
    for (const sheet of sheets) {
      for (const m of sheet.css.matchAll(CSS_URL)) {
        const t = target(sheet.path, m[1] ?? m[2] ?? m[3]);
        if (!t || wanted.has(t.path) || !take()) continue;
        wanted.add(t.path);
        cssJobs.push(async () => {
          const bytes = await fetchBytes(t.path);
          const uri = bytes && await toDataUri(bytes, t.mime);
          if (uri) inCss.set(t.path, { standIn: standIn(uri), size: uri.length });
        });
      }
    }
    await run(cssJobs);
    let spare = MAX_REPEAT_CHARS;
    for (const sheet of sheets) {
      sheet.style.textContent = sheet.css.replace(CSS_URL, (whole, dq?: string, sq?: string, bare?: string) => {
        const ref = dq ?? sq ?? bare ?? '';
        const t = target(sheet.path, ref);
        const found = t && inCss.get(t.path);
        if (!found || (found.used && (spare -= found.size) < 0)) return whole;
        found.used = true;
        // The #name after an SVG file says which part of it to draw.
        return `url("${found.standIn}${ref.includes('#') ? ref.slice(ref.indexOf('#')) : ''}")`;
      });
    }
    if (stopped()) return html;
    const doctype = /^\s*<!doctype/i.test(html) ? '<!DOCTYPE html>\n' : '';
    // data: addresses need no escaping inside the attribute.
    return doctype + doc.documentElement.outerHTML.replace(new RegExp(`${mark}-(\\d+)-`, 'g'), (_m, i) => uris[Number(i)]);
  } catch {
    return html;
  }
}
