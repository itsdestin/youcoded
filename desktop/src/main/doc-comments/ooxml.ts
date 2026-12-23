// XML-part plumbing shared by the Word and Excel comment writers. Loads jszip and linkedom, so only
// those two (lazily imported) modules may import it.
import type JSZip from 'jszip';
import { DOMParser } from 'linkedom';

export function parseXml(xml: string): Document {
  return new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document;
}

export function elementsByTag(node: Document | Element, tag: string): Element[] {
  return Array.from((node as unknown as { getElementsByTagName(t: string): ArrayLike<Element> }).getElementsByTagName(tag));
}

const XML_DECL_RE = /^<\?xml[^>]*\?>/;
const SELF_CLOSING_SPACE_RE = /(<[\w:.-]+(?:\s+[^<>]*)?) \/>/g;

// linkedom normalizes the XML declaration and writes `<tag />`; both are restored to the original's form.
function serializePart(doc: Document, originalXml: string | null): string {
  let out = doc.toString();
  if (originalXml !== null) {
    const originalDecl = originalXml.match(XML_DECL_RE);
    out = originalDecl ? out.replace(XML_DECL_RE, originalDecl[0]) : out.replace(XML_DECL_RE, '');
  }
  return out.replace(SELF_CLOSING_SPACE_RE, '$1/>');
}

/** An unchanged part goes back as its original string: a parse and reserialize is never byte-identical. */
export function writePart(zip: JSZip, name: string, changed: boolean, doc: Document, originalXml: string | null): void {
  zip.file(name, !changed && originalXml !== null ? originalXml : serializePart(doc, originalXml));
}

/** The next free `rId<n>` in a relationships part. */
export function nextRelId(relsDoc: Document): string {
  let max = 0;
  for (const el of elementsByTag(relsDoc, 'Relationship')) {
    const m = /^rId(\d+)$/.exec(el.getAttribute('Id') ?? '');
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return `rId${max + 1}`;
}
