// Pins: a multi-paragraph Word comment reads with line breaks between
// paragraphs instead of one run-together string, and survives an edit.
import { describe, it, expect } from 'vitest';
import { readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import { readDocxComments, editDocxComment } from '../src/main/doc-comments/docx-comments';

async function multiParaDocx(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await readFile(join(__dirname, 'fixtures', 'doc-comments', 'launch-brief.docx')));
  let xml = await zip.file('word/comments.xml')!.async('string');
  xml = xml.replace(
    /(<w:comment [^>]*w:id="1"[^>]*>)[\s\S]*?(<\/w:comment>)/,
    '$1<w:p w14:paraId="0000ABCD"><w:r><w:t>Please fix the totals.</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Also check</w:t><w:br/><w:t>the date.</w:t></w:r></w:p>$2',
  );
  zip.file('word/comments.xml', xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('docx comments — multi-paragraph text', () => {
  it('joins paragraphs and line breaks with newlines, and keeps them through an edit', async () => {
    const bytes = await multiParaDocx();
    const r = await readDocxComments(bytes, 'a.docx');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c = r.comments.find((x) => x.id === 'w-1');
    expect(c?.text).toBe('Please fix the totals.\nAlso check\nthe date.');

    const dir = await mkdtemp(join(tmpdir(), 'mp-'));
    try {
      const target = join(dir, 'a.docx');
      await writeFile(target, bytes);
      const res = await editDocxComment({ absolutePath: target, path: 'a.docx', id: 'w-1', text: 'One.\nTwo.' });
      expect(res.ok).toBe(true);
      const after = await readDocxComments(await readFile(target), 'a.docx');
      if (!after.ok) throw new Error('read failed');
      expect(after.comments.find((x) => x.id === 'w-1')?.text).toBe('One.\nTwo.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the comment id on the last paragraph after a multi-line edit', async () => {
    const zip = await JSZip.loadAsync(await multiParaDocx());
    let xml = await zip.file('word/comments.xml')!.async('string');
    // WHY: put the id on the LAST paragraph, where the read side looks for it.
    xml = xml.replace('<w:p w14:paraId="0000ABCD">', '<w:p>').replace('<w:p><w:r><w:t>Also check', '<w:p w14:paraId="0000ABCD"><w:r><w:t>Also check');
    zip.file('word/comments.xml', xml);
    const dir = await mkdtemp(join(tmpdir(), 'mp-'));
    try {
      const target = join(dir, 'a.docx');
      await writeFile(target, await zip.generateAsync({ type: 'nodebuffer' }));
      const res = await editDocxComment({ absolutePath: target, path: 'a.docx', id: 'w-1', text: 'One.\nTwo.' });
      expect(res.ok).toBe(true);
      const out = await (await JSZip.loadAsync(await readFile(target))).file('word/comments.xml')!.async('string');
      const body = out.match(/<w:comment [^>]*w:id="1"[^>]*>([\s\S]*?)<\/w:comment>/)![1];
      const paras = body.match(/<w:p[ >][\s\S]*?<\/w:p>/g)!;
      expect(paras).toHaveLength(2);
      expect(paras[0]).not.toContain('0000ABCD');
      expect(paras[1]).toContain('0000ABCD');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
