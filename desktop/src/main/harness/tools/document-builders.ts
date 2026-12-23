// Turns MakeDocument's structured content into file bytes (.xlsx, .docx) or print HTML (.pdf). No Electron here.
// The .docx writer is hand-rolled on jszip (already shipped): the Office converter is an optional add-on and cannot
// start a document from nothing.

type Cell = string | number | boolean | null;

export interface SheetSpec {
  name: string;
  columns?: Array<{ header?: string; format?: string; width?: number }>;
  rows: Cell[][];
}

export interface Block {
  type: 'heading' | 'paragraph' | 'bullets' | 'numbered' | 'table';
  text?: string;
  level?: number;
  items?: string[];
  header?: string[];
  rows?: Cell[][];
}

/** A content problem the model can fix by calling again. */
export class DocumentContentError extends Error {}

// --- Spreadsheets ---

const FORMAT_PRESETS: Record<string, string> = {
  text: '@',
  integer: '#,##0',
  number: '#,##0.00',
  currency: '$#,##0.00',
  percent: '0.0%',
  date: 'yyyy-mm-dd',
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
// A year and no hours/seconds, or day+month letters: a custom date format such as "d mmm yyyy".
const DATE_FORMAT = /y{2,4}|d{1,4}[^a-z]*m{1,5}|m{1,5}[^a-z]*d{1,4}/i;

function cellValue(raw: Cell, numFmt: string | undefined): unknown {
  if (typeof raw !== 'string') return raw;
  if (numFmt === '@') return raw;
  if (raw.length > 1 && raw.startsWith('=')) return { formula: raw.slice(1) };
  // The spreadsheet convention for text that really begins with "=".
  if (raw.startsWith("'=")) return raw.slice(1);
  if (!numFmt) return raw;
  const isDate = DATE_FORMAT.test(numFmt);
  const date = isDate ? ISO_DATE.exec(raw) : null;
  if (date) {
    const value = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])));
    // "2026-02-31" rolls over into March: keep what was written instead.
    return value.toISOString().startsWith(raw) ? value : raw;
  }
  // Small models send numbers as strings; in a number column they must still add up.
  return !isDate && PLAIN_NUMBER.test(raw) ? Number(raw) : raw;
}

function checkSheetNames(sheets: SheetSpec[]): void {
  const seen = new Set<string>();
  for (const { name } of sheets) {
    if (!name.trim() || name.length > 31 || /[[\]:*?/\\]/.test(name) || name.startsWith("'") || name.endsWith("'")) {
      throw new DocumentContentError(
        `"${name}" is not a valid sheet name: use 1-31 characters without [ ] : * ? / \\ and no apostrophe at either end.`,
      );
    }
    if (seen.has(name.toLowerCase())) throw new DocumentContentError(`Two sheets are both named "${name}". Sheet names must differ.`);
    seen.add(name.toLowerCase());
  }
}

export async function buildXlsx(sheets: SheetSpec[]): Promise<Buffer> {
  checkSheetNames(sheets);
  // Loaded on first use: exceljs is large and launch does not need it.
  const ExcelJS = (await import('exceljs')).default;
  const book = new ExcelJS.Workbook();
  // Formulas are written without results, so ask the opening app to work them out.
  book.calcProperties.fullCalcOnLoad = true;
  for (const spec of sheets) {
    const sheet = book.addWorksheet(spec.name);
    const columns = spec.columns ?? [];
    const hasHeader = columns.some((c) => c.header !== undefined);
    const widths: number[] = [];
    const measure = (i: number, text: string) => { widths[i] = Math.max(widths[i] ?? 0, text.length); };
    if (hasHeader) {
      const row = sheet.addRow(columns.map((c) => c.header ?? ''));
      row.font = { bold: true };
      columns.forEach((c, i) => measure(i, c.header ?? ''));
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
    }
    for (const cells of spec.rows) {
      const formats = cells.map((_, i) => {
        const f = columns[i]?.format;
        return f === undefined ? undefined : FORMAT_PRESETS[f] ?? f;
      });
      const row = sheet.addRow(cells.map((v, i) => cellValue(v, formats[i])));
      cells.forEach((v, i) => {
        const fmt = formats[i];
        if (fmt) row.getCell(i + 1).numFmt = fmt;
        // A formula's text says nothing about how wide its answer is.
        const text = v === null || (typeof v === 'string' && v.startsWith('=')) ? '' : String(v);
        measure(i, text);
      });
    }
    const count = Math.max(columns.length, widths.length);
    for (let i = 0; i < count; i++) {
      // +3: room for the number format's symbols and the cell's padding.
      sheet.getColumn(i + 1).width = columns[i]?.width ?? Math.min(60, Math.max(10, (widths[i] ?? 0) + 3));
    }
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

// --- Shared by .docx and .pdf ---

function checkBlocks(blocks: Block[]): void {
  blocks.forEach((b, i) => {
    const need = (ok: unknown, what: string) => {
      if (!ok) throw new DocumentContentError(`blocks[${i}] is a ${b.type} and needs ${what}.`);
    };
    if (b.type === 'heading' || b.type === 'paragraph') need(typeof b.text === 'string', '`text`');
    else if (b.type === 'bullets' || b.type === 'numbered') need(b.items?.length, '`items`');
    else need(b.rows?.length || b.header?.length, '`header` and/or `rows`');
  });
}

/** Splits **bold** out of a line: models write it even when asked for plain text. */
function boldRuns(text: string): Array<{ text: string; bold: boolean }> {
  return text.split(/\*\*([^*\n]+)\*\*/).map((part, i) => ({ text: part, bold: i % 2 === 1 })).filter((r) => r.text !== '');
}

// Characters XML 1.0 cannot hold: one of them makes Word refuse the whole file.
// oxlint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function escapeXml(s: string): string {
  return s.replace(NOT_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const tableRows = (b: Block): { header: Cell[] | null; rows: Cell[][]; width: number } => {
  const header = b.header?.length ? b.header : null;
  const rows = b.rows ?? [];
  const width = rows.reduce((w, r) => Math.max(w, r.length), header?.length ?? 1);
  return { header, rows, width };
};
const cellText = (v: Cell | undefined): string => (v === null || v === undefined ? '' : String(v));

// --- Word ---

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WORD = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

function wRun(text: string, bold: boolean): string {
  const body = text.split('\n').map((line) =>
    line.split('\t').map((part) => `<w:t xml:space="preserve">${escapeXml(part)}</w:t>`).join('<w:tab/>')).join('<w:br/>');
  return `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}${body}</w:r>`;
}

function wPara(text: string, props = '', allBold = false): string {
  const runs = boldRuns(text.replace(/\r\n?/g, '\n')).map((r) => wRun(r.text, allBold || r.bold)).join('');
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${runs}</w:p>`;
}

function wTable(b: Block): string {
  const { header, rows, width } = tableRows(b);
  const colWidth = Math.floor(9360 / width);
  const edge = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`;
  const row = (cells: Cell[], head: boolean) => `<w:tr>${head ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${
    Array.from({ length: width }, (_, i) =>
      `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/></w:tcPr>${wPara(cellText(cells[i]), '<w:spacing w:after="0"/>', head)}</w:tc>`).join('')
  }</w:tr>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(edge).join('')}</w:tblBorders>`
    + '<w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>'
    + `<w:tblGrid>${`<w:gridCol w:w="${colWidth}"/>`.repeat(width)}</w:tblGrid>`
    + (header ? row(header, true) : '') + rows.map((r) => row(r, false)).join('') + '</w:tbl>';
}

function wStyles(): string {
  const style = (id: string, name: string, pPr: string, rPr: string) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`;
  const heading = (level: number, halfPoints: number) => style(`Heading${level}`, `heading ${level}`,
    `<w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${level - 1}"/>`, `<w:b/><w:sz w:val="${halfPoints}"/>`);
  return `${XML_HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>`
    + '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + heading(1, 32) + heading(2, 28) + heading(3, 24)
    + style('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/>', '')
    + '</w:styles>';
}

export async function buildDocx(blocks: Block[]): Promise<Buffer> {
  checkBlocks(blocks);
  const JSZip = (await import('jszip')).default;
  // numId 1 is the bullet list; each numbered list gets its own id so it starts again at 1.
  let numberedLists = 0;
  const body = blocks.map((b, i) => {
    switch (b.type) {
      case 'heading':
        return wPara(b.text!, `<w:pStyle w:val="Heading${Math.min(3, Math.max(1, b.level ?? 1))}"/>`);
      case 'paragraph':
        return wPara(b.text!);
      case 'bullets':
      case 'numbered': {
        const numId = b.type === 'bullets' ? 1 : 2 + numberedLists++;
        return b.items!.map((item) => wPara(item, `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`)).join('');
      }
      default:   // table
        // The empty paragraph keeps two tables in a row from merging into one.
        // Word has no space-before on a table, so one that follows a list would touch it.
        return `${/^(bullets|numbered)$/.test(blocks[i - 1]?.type ?? '') ? '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p>' : ''}${wTable(b)}<w:p/>`;
    }
  }).join('');

  const level = (fmt: string, text: string) =>
    `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>`;
  const numbering = `${XML_HEAD}<w:numbering ${W}>`
    + `<w:abstractNum w:abstractNumId="0">${level('bullet', '•')}</w:abstractNum>`
    + `<w:abstractNum w:abstractNumId="1">${level('decimal', '%1.')}</w:abstractNum>`
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
    + Array.from({ length: numberedLists }, (_, i) =>
      `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('')
    + '</w:numbering>';

  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/word/document.xml" ContentType="${WORD}.document.main+xml"/>`
    + `<Override PartName="/word/styles.xml" ContentType="${WORD}.styles+xml"/>`
    + `<Override PartName="/word/numbering.xml" ContentType="${WORD}.numbering+xml"/></Types>`);
  const rels = (list: Array<[string, string]>) => `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + list.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join('') + '</Relationships>';
  zip.file('_rels/.rels', rels([['officeDocument', 'word/document.xml']]));
  zip.file('word/_rels/document.xml.rels', rels([['styles', 'styles.xml'], ['numbering', 'numbering.xml']]));
  zip.file('word/document.xml', `${XML_HEAD}<w:document ${W}><w:body>${body || '<w:p/>'}`
    + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>');
  zip.file('word/styles.xml', wStyles());
  zip.file('word/numbering.xml', numbering);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// --- PDF (printed from HTML) ---

const html = (text: string): string =>
  boldRuns(text.replace(/\r\n?/g, '\n'))
    .map((r) => (r.bold ? `<strong>${escapeXml(r.text)}</strong>` : escapeXml(r.text)))
    .join('');

const PRINT_CSS = [
  'body{font:11pt/1.45 Calibri,Carlito,"Segoe UI",Helvetica,Arial,sans-serif;color:#000;margin:0;overflow-wrap:break-word}',
  'h1,h2,h3{line-height:1.25;margin:1.1em 0 .45em;break-after:avoid}h1{font-size:17pt}h2{font-size:14pt}h3{font-size:12pt}',
  'body>:first-child{margin-top:0}p{margin:0 0 .75em;white-space:pre-wrap}ul,ol{margin:0 0 .75em;padding-left:1.6em}li{margin:.2em 0;white-space:pre-wrap}',
  'table{border-collapse:collapse;width:100%;margin:0 0 1em}th,td{border:1px solid #999;padding:4px 7px;text-align:left;vertical-align:top;white-space:pre-wrap}',
  'thead{display:table-header-group}tr{break-inside:avoid}',
].join('');

export function buildPrintHtml(blocks: Block[]): string {
  checkBlocks(blocks);
  const body = blocks.map((b) => {
    switch (b.type) {
      case 'heading': {
        const level = Math.min(3, Math.max(1, b.level ?? 1));
        return `<h${level}>${html(b.text!)}</h${level}>`;
      }
      case 'paragraph':
        return `<p>${html(b.text!)}</p>`;
      case 'bullets':
      case 'numbered': {
        const tag = b.type === 'bullets' ? 'ul' : 'ol';
        return `<${tag}>${b.items!.map((i) => `<li>${html(i)}</li>`).join('')}</${tag}>`;
      }
      default: {   // table
        const { header, rows, width } = tableRows(b);
        const row = (cells: Cell[], tag: 'th' | 'td') =>
          `<tr>${Array.from({ length: width }, (_, i) => `<${tag}>${html(cellText(cells[i]))}</${tag}>`).join('')}</tr>`;
        return `<table>${header ? `<thead>${row(header, 'th')}</thead>` : ''}<tbody>${rows.map((r) => row(r, 'td')).join('')}</tbody></table>`;
      }
    }
  }).join('\n');
  // The page loads nothing: the policy shuts out anything a text value might smuggle in.
  return '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'
    + `<style>${PRINT_CSS}</style></head><body>${body}</body></html>`;
}
