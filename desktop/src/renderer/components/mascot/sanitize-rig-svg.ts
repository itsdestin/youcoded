import DOMPurify from 'dompurify';
import { sanitizeCSS } from '../../themes/theme-validator';

/**
 * SECURITY BOUNDARY: theme SVG is third-party and inline SVG runs in our renderer with
 * window.claude. Three passes, the LAST is the guarantee: (1) parse as XML keeping only
 * elements and text (XML and HTML disagree where comments and `<?…?>` end); (2) tag blocklist,
 * case-insensitive, and attribute scrub; (3) DOMPurify, which uses the page's own HTML parser.
 * Theme CI (audit-svg-safety.mjs) does not see hand-installed themes. Null = not parseable SVG.
 */
const BLOCKED_TAGS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'link', 'meta', 'style',
  'animate', 'animatetransform', 'animatemotion', 'set',
]);

/** The only external-looking href kept. */
const DATA_IMAGE_RASTER = /^data:image\/(?:png|jpe?g|gif|webp|avif);/i;

/** In a picture's attribute only a part of the same picture, `url(#…)`, may be named. The stylesheet cleaner reads it
 *  first (it decodes escapes); what it leaves alone is then held to that. */
function reachesOutside(value: string): boolean {
  if (sanitizeCSS(value) !== value) return true;
  const plain = value.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_m, hex: string, ch: string) => (hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : ch));
  return /url\s*\(\s*(?!['"]?\s*(?:#|data:image\/(?:png|jpe?g|gif|webp|avif)))/i.test(plain) || /image-set\s*\(|cross-fade\s*\(|\bsrc\s*\(|\bimage\s*\(|@import/i.test(plain);
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

const PURIFY_SVG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  // Rigs may reuse parts with `<use>`; DOMPurify still strips non-same-document hrefs.
  ADD_TAGS: ['use'],
  FORBID_TAGS: ['style', 'animate', 'animateTransform', 'animateMotion', 'set', 'foreignObject'],
};

/**
 * Pass 3 alone, for markup re-serialized from a live rig. Fails CLOSED: an unsupported
 * DOMPurify returns its input unchanged, which would be a total bypass.
 */
export function purifySvgMarkup(markup: string): string {
  if (!DOMPurify.isSupported) return '';
  return DOMPurify.sanitize(markup, PURIFY_SVG);
}

export function sanitizeRigSvg(svgText: string): string | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  } catch {
    return null;
  }
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) return null;

  // Pass 1. Copy childNodes first: removing from a live list skips siblings.
  const keepElementsAndText = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === ELEMENT_NODE) keepElementsAndText(child);
      else if (child.nodeType === CDATA_SECTION_NODE) node.replaceChild(doc.createTextNode(child.nodeValue ?? ''), child);
      else if (child.nodeType !== TEXT_NODE) node.removeChild(child);
    }
  };
  keepElementsAndText(root);

  // Pass 2.
  for (const el of Array.from(root.getElementsByTagName('*'))) {
    if (BLOCKED_TAGS.has(el.localName.toLowerCase())) el.parentNode?.removeChild(el);
  }

  const scrub = (el: Element): void => {
    // Array.from: the tsconfig lacks DOM.Iterable.
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if (name === 'href' || name === 'xlink:href') {
        // Same-document refs and RASTER data URIs only (svg+xml would be another document).
        if (!(value.startsWith('#') || DATA_IMAGE_RASTER.test(value))) {
          el.removeAttribute(attr.name);
        }
      } else if (!name.startsWith('xmlns') && reachesOutside(value)) {
        // fill="url(https://…)" and style="fill:u\72l(…)" load it
        el.removeAttribute(attr.name);
      }
    }
    for (const child of Array.from(el.children)) scrub(child);
  };
  scrub(root);

  // Pass 3.
  const clean = purifySvgMarkup(new XMLSerializer().serializeToString(root));
  return /^\s*<svg[\s>]/i.test(clean) ? clean : null;
}
