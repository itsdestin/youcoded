// Real Office packages built in memory for tests/read-office.test.ts: no binary files in the repo, and
// each test can see what its file holds.
import JSZip from 'jszip';
import ExcelJS from 'exceljs';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const zipUp = (parts: Record<string, string>): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(parts)) zip.file(name, body);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ── Word ──
export const wPara = (text: string, style?: string, extra = '') =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extra}</w:pPr><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
export const wTable = (rows: string[][]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${wPara(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
export const wList = (text: string) => wPara(text, undefined, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');

export function makeDocx(body: string): Promise<Buffer> {
  const style = (id: string, name: string) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/></w:style>`;
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  return zipUp({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/styles.xml': `${XML}<w:styles ${W}>${style('Title', 'Title')}${style('Heading1', 'heading 1')}${style('Heading2', 'heading 2')}</w:styles>`,
    'word/numbering.xml': `${XML}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    'word/document.xml': `${XML}<w:document ${W}><w:body>${body}</w:body></w:document>`,
  });
}

// ── Excel ──
export async function makeXlsx(build: (wb: ExcelJS.Workbook) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ── PowerPoint ──
export interface FixtureSlide { title?: string; body?: string[]; notes?: string; table?: string[][]; hidden?: boolean }

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (list: Array<[string, string, string]>) =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
const aPara = (t: string) => `<a:p><a:r><a:t>${esc(t)}</a:t></a:r></a:p>`;
const shape = (ph: string, paragraphs: string[]) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="1" name="s"/><p:cNvSpPr/><p:nvPr><p:ph ${ph}/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/>${paragraphs.map(aPara).join('')}</p:txBody></p:sp>`;

/** Slides are written to FILES in reverse order, so only presentation.xml gives the right one. */
export function makePptx(slides: FixtureSlide[]): Promise<Buffer> {
  const parts: Record<string, string> = {};
  const file = (i: number) => slides.length - i;
  slides.forEach((s, i) => {
    const n = file(i);
    const table = s.table
      ? `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>${s.table.map((r) => `<a:tr>${r.map((c) => `<a:tc><a:txBody>${aPara(c)}</a:txBody></a:tc>`).join('')}</a:tr>`).join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
      : '';
    parts[`ppt/slides/slide${n}.xml`] = `${XML}<p:sld ${NS}${s.hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${s.title ? shape('type="title"', [s.title]) : ''}${s.body ? shape('idx="1"', s.body) : ''}${table}</p:spTree></p:cSld></p:sld>`;
    if (s.notes) {
      parts[`ppt/slides/_rels/slide${n}.xml.rels`] = rels([['rId1', 'notesSlide', `../notesSlides/notesSlide${n}.xml`]]);
      parts[`ppt/notesSlides/notesSlide${n}.xml`] = `${XML}<p:notes ${NS}><p:cSld><p:spTree>${shape('type="sldNum"', ['7'])}${shape('type="body" idx="1"', [s.notes])}</p:spTree></p:cSld></p:notes>`;
    }
  });
  parts['ppt/presentation.xml'] = `${XML}<p:presentation ${NS}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${file(i)}"/>`).join('')}</p:sldIdLst></p:presentation>`;
  parts['ppt/_rels/presentation.xml.rels'] = rels(slides.map((_, i) => [`rId${file(i)}`, 'slide', `slides/slide${file(i)}.xml`]));
  return zipUp(parts);
}

/** What a password makes of any modern Office file: an OLE container holding an EncryptedPackage stream. */
export const passwordProtected = (): Buffer =>
  Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(1016), Buffer.from('EncryptedPackage', 'utf16le'), Buffer.alloc(512)]);
/** The old .doc container: OLE, not encrypted. */
export const oldFormat = (): Buffer =>
  Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(1016), Buffer.from('WordDocument', 'utf16le')]);
