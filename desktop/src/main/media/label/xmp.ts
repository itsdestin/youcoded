// The XMP packet every container carries. Pure and dependency-free.
export interface LabelInfo { maker: string; madeAt: string }

export const DIGITAL_SOURCE_TYPE = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';

/** Thrown by the byte writers when the input is not a file of the claimed kind. */
export class LabelError extends Error {}

// WHY ASCII-only: the same packet goes into ID3 (Latin-1 text), RIFF and PNG
// iTXt. Escaping every non-ASCII character as a numeric reference keeps the
// bytes valid in all of them, and any XMP reader decodes the references.
function esc(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    // WHY dropped, not referenced: these cannot appear in XML 1.0 even as numeric references.
    else if ((c < 0x20 && c !== 9 && c !== 10 && c !== 13) || c === 0x7f || (c >= 0xd800 && c <= 0xdfff) || c === 0xfffe || c === 0xffff) out += '';
    else if (c > 0x7e || c < 0x20) out += `&#x${c.toString(16).toUpperCase()};`;
    else out += ch;
  }
  return out;
}

export function buildXmp(info: LabelInfo): Buffer {
  const xml =
    '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about=""' +
    ' xmlns:xmp="http://ns.adobe.com/xap/1.0/"' +
    ' xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-12/"' +
    ' xmlns:yc="https://youcoded.app/ns/1.0/"' +
    ` Iptc4xmpExt:DigitalSourceType="${DIGITAL_SOURCE_TYPE}"` +
    ' xmp:CreatorTool="YouCoded"' +
    ` xmp:CreateDate="${esc(info.madeAt)}"` +
    ` yc:Maker="${esc(info.maker)}"/>` +
    '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  return Buffer.from(xml, 'latin1');
}

let table: Uint32Array | null = null;
export function crc32(buf: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
