// @vitest-environment node
// Deleting a Word comment must leave no range or reference mark behind: Word calls a mark that
// points at no comment "unreadable content".
import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import { deleteDocxComment, deleteDocxReply } from '../src/main/doc-comments/docx-comments';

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
    ['a doubled reference', START + RUN + END + REF + REF],
  ])('deletes a comment with %s and leaves no mark', async (_name, body) => {
    const { result, documentXml } = await deleteFrom(body);
    expect(result).toEqual({ ok: true });
    expect(documentXml).not.toMatch(/comment(RangeStart|RangeEnd|Reference)/);
  });

  // A mark inside an XML comment is not an element, so nothing removes it but the text check sees it.
  it('refuses, leaving the file as it was, when a mark would be left behind', async () => {
    const { result, unchanged } = await deleteFrom(RUN + '<!-- <w:commentReference w:id="0"/> -->');
    expect(result).toEqual({ ok: false, error: 'verify-failed' });
    expect(unchanged).toBe(true);
  });
});

const OTHER_PARTS = [
  ['word/header1.xml', 'w:hdr'],
  ['word/footer1.xml', 'w:ftr'],
  ['word/footnotes.xml', 'w:footnotes'],
  ['word/endnotes.xml', 'w:endnotes'],
] as const;

const marked = (id: number) =>
  `<w:commentRangeStart w:id="${id}"/>${RUN}<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r>`;

// Comment 0 has one reply (comment 1); both are marked in `part`, an unrelated header is not.
async function threadIn(part: string, root: string) {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-delete-marks-'));
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/><Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/></Types>');
  zip.file('word/document.xml', `<w:document ${NS}><w:body><w:p>${RUN}</w:p></w:body></w:document>`);
  zip.file(part, `<${root} ${NS}><w:p>${marked(0)}${marked(1)}</w:p></${root}>`);
  zip.file('word/header9.xml', `<w:hdr ${NS} ><w:p>${RUN}</w:p></w:hdr>`);
  const comment = (id: number, pid: string) =>
    `<w:comment w:id="${id}" w:author="P" w:date="2026-01-01T00:00:00Z"><w:p w14:paraId="${pid}"><w:r><w:t>Text.</w:t></w:r></w:p></w:comment>`;
  zip.file('word/comments.xml', `<w:comments ${NS}>${comment(0, '0F000001')}${comment(1, '0F000002')}</w:comments>`);
  zip.file('word/commentsExtended.xml', `<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:commentEx w15:paraId="0F000001" w15:done="0"/><w15:commentEx w15:paraId="0F000002" w15:paraIdParent="0F000001" w15:done="0"/></w15:commentsEx>`);
  const before = await zip.generateAsync({ type: 'nodebuffer' });
  const target = join(dir, 'f.docx');
  await writeFile(target, before);
  const texts = async (bytes: Buffer) => {
    const z = await JSZip.loadAsync(bytes);
    const read = (name: string) => z.file(name)!.async('string');
    return { part: await read(part), document: await read('word/document.xml'), other: await read('word/header9.xml') };
  };
  const finish = async () => {
    const after = await readFile(target);
    await rm(dir, { recursive: true, force: true });
    return { before: await texts(before), after: await texts(after) };
  };
  return { target, finish };
}

describe.each(OTHER_PARTS)('deleting a comment marked in %s', (part, root) => {
  it('removes the whole thread\'s marks there and rewrites no part without them', async () => {
    const { target, finish } = await threadIn(part, root);
    expect(await deleteDocxComment({ absolutePath: target, path: 'f.docx', id: 'w-0' })).toEqual({ ok: true });
    const { before, after } = await finish();
    expect(after.part).not.toMatch(/comment(RangeStart|RangeEnd|Reference)/);
    expect(after.document).toBe(before.document);
    expect(after.other).toBe(before.other);
  });

  it('removes only the reply\'s marks when one reply is deleted', async () => {
    const { target, finish } = await threadIn(part, root);
    expect(await deleteDocxReply({ absolutePath: target, path: 'f.docx', id: 'w-0', replyId: 'w-0-r1' })).toEqual({ ok: true });
    const { after } = await finish();
    expect(after.part).not.toMatch(/w:id="1"/);
    expect(after.part.match(/comment(RangeStart|RangeEnd|Reference) w:id="0"/g)).toHaveLength(3);
  });
});
