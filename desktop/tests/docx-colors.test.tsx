// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { convertDocx } from '../src/renderer/components/artifact-views/docx-convert-jobs';
import { setConnectionMode } from '../src/renderer/platform';
import { sanitizeDocHtml } from '../src/renderer/components/artifact-views/sanitize-doc-html';

async function show(runs: string): Promise<string> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${runs}</w:p></w:body></w:document>`);
  return sanitizeDocHtml(await convertDocx(await zip.generateAsync({ type: 'uint8array' }), null).promise);
}
const run = (props: string, text = 'hi') => `<w:r><w:rPr>${props}</w:rPr><w:t>${text}</w:t></w:r>`;

it('a computer’s own preview keeps to what its note says: no colours', async () => {
  expect(await show(run('<w:color w:val="2F6FD6"/>'))).toBe('<p>hi</p>');
});

describe('colours in the Word reading view on a paired phone', () => {
  beforeAll(() => setConnectionMode('remote'));
  afterAll(() => setConnectionMode('local'));
  it('shows a highlight', async () => {
    expect(await show(run('<w:highlight w:val="yellow"/>'))).toBe('<p><span style="color:#000000;background-color:#ffff00">hi</span></p>');
  });
  it('shows a text colour, with bold kept', async () => {
    const html = await show(run('<w:b/><w:color w:val="2F6FD6"/>'));
    expect(html).toContain('#2f6fd6');
    expect(html).toContain('<strong>');
  });
  it('shows both together', async () => {
    expect(await show(run('<w:color w:val="d23b3b"/><w:highlight w:val="cyan"/>'))).toContain('color:#d23b3b;background-color:#00ffff');
  });
  it('leaves ordinary, black and automatic text to the theme', async () => {
    expect(await show(run('<w:color w:val="000000"/>', 'a') + run('<w:color w:val="auto"/>', 'b') + run('<w:highlight w:val="none"/>', 'c'))).toBe('<p>abc</p>');
  });
  it('ignores the old formatting inside a tracked change', async () => {
    expect(await show(run('<w:rPrChange w:id="1"><w:rPr><w:highlight w:val="red"/></w:rPr></w:rPrChange>'))).toBe('<p>hi</p>');
  });
});
