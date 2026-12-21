// WHY: Word links a comment's resolved flag and reply parent to the LAST
// paragraph of the comment. This pins that a two-paragraph comment reads as
// resolved with its reply nested, and that resolve/reply from the app write
// under the last paragraph's id.
import { describe, it, expect } from 'vitest';
import { writeFile, readFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import { readDocxComments, resolveDocxComment, replyToDocxComment } from '../src/main/doc-comments/docx-comments';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const W14 = 'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
const W15 = 'xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

async function build(extended: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/><Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/></Types>`);
  zip.file('_rels/.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/_rels/document.xml.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentsExtended" Target="commentsExtended.xml"/></Relationships>`);
  zip.file('word/document.xml', `${XML}<w:document ${W} ${W14}><w:body><w:p w14:paraId="E0000001"><w:commentRangeStart w:id="0"/><w:commentRangeStart w:id="1"/><w:r><w:t>Anchored text.</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p></w:body></w:document>`);
  zip.file('word/comments.xml', `${XML}<w:comments ${W} ${W14}><w:comment w:id="0" w:author="Priya" w:date="2026-09-26T09:00:00Z"><w:p w14:paraId="F0000001"><w:r><w:t>Para one.</w:t></w:r></w:p><w:p w14:paraId="F0000002"><w:r><w:t>Para two.</w:t></w:r></w:p></w:comment><w:comment w:id="1" w:author="Sam" w:date="2026-09-26T09:05:00Z"><w:p w14:paraId="F0000003"><w:r><w:t>Reply.</w:t></w:r></w:p></w:comment></w:comments>`);
  zip.file('word/commentsExtended.xml', `${XML}<w15:commentsEx ${W15}>${extended}</w15:commentsEx>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('docx comments with a paragraph break', () => {
  it('reads resolved state and replies keyed to the LAST paragraph', async () => {
    const bytes = await build(`<w15:commentEx w15:paraId="F0000002" w15:done="1"/><w15:commentEx w15:paraId="F0000003" w15:paraIdParent="F0000002" w15:done="0"/>`);
    const r = await readDocxComments(bytes, 'a.docx');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.comments).toHaveLength(1);
    expect(r.comments[0].resolved).toBe(true);
    expect(r.comments[0].replies).toHaveLength(1);
  });

  it('writes resolve and reply links under the last paragraph id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ycd-multipara-'));
    try {
      const target = join(dir, 'a.docx');
      await writeFile(target, await build(`<w15:commentEx w15:paraId="F0000002" w15:done="0"/>`));
      const id = (await readDocxComments(await readFile(target), 'a.docx') as any).comments[0].id;
      expect((await resolveDocxComment({ absolutePath: target, path: 'a.docx', id })).ok).toBe(true);
      const rep = await replyToDocxComment({ absolutePath: target, path: 'a.docx', id, text: 'hi', author: 'user' });
      expect(rep.ok).toBe(true);
      const ext = await (await JSZip.loadAsync(await readFile(target))).file('word/commentsExtended.xml')!.async('string');
      expect(ext).toMatch(/w15:paraId="F0000002"[^>]*w15:done="1"|w15:done="1"[^>]*w15:paraId="F0000002"/);
      expect(ext).toContain('w15:paraIdParent="F0000002"');
      expect(ext).not.toContain('w15:paraIdParent="F0000001"');
      expect(ext).not.toContain('w15:paraId="F0000001"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
