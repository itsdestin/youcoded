// @vitest-environment node
// Deleting a Word comment must leave no range or reference mark behind: Word calls a mark that
// points at no comment "unreadable content".
import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import { deleteDocxComment } from '../src/main/doc-comments/docx-comments';

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
const RUN = '<w:r><w:t>Hello.</w:t></w:r>';
const START = '<w:commentRangeStart w:id="0"/>';
const END = '<w:commentRangeEnd w:id="0"/>';
const REF = '<w:r><w:commentReference w:id="0"/></w:r>';

async function deleteFrom(body: string) {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-delete-marks-'));
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>');
  zip.file('word/document.xml', `<w:document ${NS}><w:body><w:p>${body}</w:p></w:body></w:document>`);
  zip.file('word/comments.xml', `<w:comments ${NS}><w:comment w:id="0" w:author="P" w:date="2026-01-01T00:00:00Z"><w:p w14:paraId="0F000001"><w:r><w:t>Root.</w:t></w:r></w:p></w:comment></w:comments>`);
  const before = await zip.generateAsync({ type: 'nodebuffer' });
  const target = join(dir, 'f.docx');
  await writeFile(target, before);
  const result = await deleteDocxComment({ absolutePath: target, path: 'f.docx', id: 'w-0' });
  const after = await readFile(target);
  const documentXml = await (await JSZip.loadAsync(after)).file('word/document.xml')!.async('string');
  await rm(dir, { recursive: true, force: true });
  return { result, documentXml, unchanged: before.equals(after) };
}

describe('deleteDocxComment with a partial anchor', () => {
  it.each([
    ['only a reference', RUN + REF],
    ['only a range start', START + RUN],
    ['only a range end', RUN + END],
    ['no mark at all', RUN],
    ['all three marks', START + RUN + END + REF],
  ])('deletes a comment with %s and leaves no mark', async (_name, body) => {
    const { result, documentXml } = await deleteFrom(body);
    expect(result).toEqual({ ok: true });
    expect(documentXml).not.toMatch(/comment(RangeStart|RangeEnd|Reference)/);
  });

  it('refuses, leaving the file as it was, when a mark would be left behind', async () => {
    const { result, unchanged } = await deleteFrom(START + RUN + END + REF + REF);
    expect(result).toEqual({ ok: false, error: 'verify-failed' });
    expect(unchanged).toBe(true);
  });
});
