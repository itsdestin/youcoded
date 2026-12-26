// Word-document comments, end to end through the real reader and writer (src/main/doc-comments/docx-comments.ts):
// reading comments off real .docx files, then every change a person can make to a comment and what the saved file
// must look like afterwards. Fixtures: tests/fixtures/doc-comments/*.docx plus small in-memory documents from
// tests/helpers/word-comments-rig.ts. No renderer or DOM is involved (Electron's main process has none).
import { describe, it, expect, vi } from 'vitest';
import { readFile, writeFile, rm, stat } from 'fs/promises';
import { basename, dirname, join } from 'path';
import JSZip from 'jszip';
import {
  readDocxComments, addDocxComment, replyToDocxComment, resolveDocxComment, reopenDocxComment, moveDocxComment,
  editDocxComment, editDocxReply, deleteDocxComment, deleteDocxReply, writeDocxMutation, DOCX_BACKUP_SUFFIX,
} from '../src/main/doc-comments/docx-comments';
import { backupPathFor } from '../src/main/doc-comments/write-pipeline';
import { buildDeclaredOversizeZip, buildRealZipBomb, buildCorruptedEntryZip } from './fixtures/doc-comments/oversized-zip';
import {
  loadFixture, textSelector, withDocx, part, readSaved, quoteOf, attr, selfClosingTags, findCommentBlock,
  paragraphTokens, docxWithParagraph, docxWithGappedIds, docxWithWordMadeReply,
} from './helpers/word-comments-rig';

const exists = (p: string) => stat(p).then(() => true, () => false);
const BRIEF = 'launch-brief.docx';
const P = 'docs/doc.docx';
const GOAL = 'Move 30% of weekly active users to the new app within six weeks of launch.';
const MARKETING = 'Marketing emails go out the same morning as the public launch.';
// WHY a named budget: the one genuinely heavy test builds and unpacks a real 201 MB zip bomb (2.3 s alone,
// measured 2026-09-28); under `verify.sh --full` everything runs at once, so allow ~50x.
const REAL_ZIP_BOMB_BUDGET_MS = 120_000;
const OPEN = { path: P, author: 'user' as const };
const add = (absolutePath: string, exact: string, text = 'x') => addDocxComment({ absolutePath, path: P, selector: textSelector(exact), text, author: 'user' });

describe('reading Word comments', () => {
  it('runs in plain Node: no browser DOM exists, so nothing here can lean on one', () => {
    expect(typeof (globalThis as { DOMParser?: unknown }).DOMParser).toBe('undefined');
  });

  it('shows authors, resolved state, reply threads and quoted text with context for a real Word file', async () => {
    const r = await readDocxComments(await loadFixture(BRIEF), 'docs/launch-brief.docx');
    if (!r.ok) throw new Error('unreadable');
    expect(r.comments).toHaveLength(2);
    const goal = r.comments.find((c) => c.text.startsWith('Is 30% realistic'))!;
    expect(goal).toMatchObject({ author: 'person:Priya Shah', resolved: true, replies: [], path: 'docs/launch-brief.docx' });
    expect(quoteOf(goal)).toBe(GOAL);

    const thread = r.comments.find((c) => c.text.startsWith('Legal needs'))!;
    expect(thread.resolved).toBe(false);
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]).toMatchObject({ author: 'person:Marcus Lee', id: `${thread.id}-r1` });
    // A reply is never also listed as its own top-level comment.
    expect(r.comments.some((c) => c.text.includes('Confirmed with legal'))).toBe(false);
    if (thread.selector.kind !== 'text') throw new Error('expected a text selector');
    expect(thread.selector.selector.exact).toBe('Beta opens to 500 customers on March 10');
    expect(thread.selector.selector.prefix.length).toBeGreaterThan(0);
    expect(thread.selector.selector.suffix).toContain(', with the public launch');
  });

  it('captures a quote that spans several runs and a paragraph break, and finds a comment buried thousands of levels deep', async () => {
    const span = (await readDocxComments(await loadFixture('spanning-comment.docx'), 'a.docx')) as any;
    expect(span.comments).toHaveLength(1);
    const sel = span.comments[0].selector.selector;
    expect(sel.exact).toBe('first half \nsecond half.');
    expect(sel.prefix).toContain('Before the change:');
    expect(sel.suffix).toContain('After the note.');

    // WHY: a recursive walk overflows the call stack under ~5,000 levels; the deep fixture proves the walk is iterative.
    const deep = (await readDocxComments(await loadFixture('deeply-nested.docx'), 'b.docx')) as any;
    expect(deep.comments).toHaveLength(1);
    expect(quoteOf(deep.comments[0])).toBe(deep.comments[0].text);
  });

  it('refuses files it cannot trust, honestly and without throwing', async () => {
    expect(await readDocxComments(await loadFixture('no-comments.docx'), 'a.docx')).toEqual({ ok: true, comments: [] });
    expect(await readDocxComments(Buffer.from('not a docx'), 'a.docx')).toEqual({ ok: false, error: 'invalid-docx' });
    const parts = { 'word/document.xml': '<w:document><w:body/></w:document>', 'word/comments.xml': '<w:comments/>' };
    for (const lying of ['word/comments.xml', 'word/document.xml']) {
      const bytes = await buildDeclaredOversizeZip(parts, lying, 500 * 1024 * 1024);
      expect(await readDocxComments(bytes, 'a.docx')).toEqual({ ok: false, error: 'archive-too-large' });
    }
    // A damaged entry is "invalid", never mislabelled as "too large".
    const corrupt = await buildCorruptedEntryZip({ ...parts, 'word/comments.xml': '<w:comments><w:comment w:id="0"/></w:comments>' }, 'word/comments.xml');
    expect(await readDocxComments(corrupt, 'a.docx')).toEqual({ ok: false, error: 'invalid-docx' });
  });

  it('refuses an archive whose REAL unpacked size is over the ceiling, with no lie in its metadata', async () => {
    const bytes = await buildRealZipBomb({ 'word/document.xml': '<w:document><w:body/></w:document>' }, 'word/comments.xml', 201 * 1024 * 1024);
    expect(await readDocxComments(bytes, 'a.docx')).toEqual({ ok: false, error: 'archive-too-large' });
  }, REAL_ZIP_BOMB_BUDGET_MS);
});

describe('adding a comment', () => {
  it('shows up on re-reading with its quote, leaving existing Word comments untouched', async () => {
    await withDocx(BRIEF, async (target) => {
      const r = await add(target, MARKETING, 'Confirm the send time with marketing.');
      if (!r.ok) throw new Error('add failed');
      expect(r.id).toMatch(/^w-\d+$/);
      const comments = await readSaved(target);
      const added = comments.find((c) => c.id === r.id)!;
      expect(added).toMatchObject({ text: 'Confirm the send time with marketing.', author: 'person:You', resolved: false });
      expect(quoteOf(added)).toBe(MARKETING);
      expect(comments.find((c) => c.id === 'w-0')).toMatchObject({ author: 'person:Priya Shah', resolved: true });
    });
  });

  it('writes the comment with this computer\'s clock time and reads it back as the same moment', async () => {
    vi.stubEnv('TZ', 'America/Phoenix');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T04:23:11.500Z'));
    try {
      await withDocx(BRIEF, async (target) => {
        const r = await add(target, MARKETING, 'When?');
        expect(r.ok).toBe(true);
        expect(await part(target, 'word/comments.xml')).toContain('w:date="2026-12-22T21:23:11Z"');
        expect((await readSaved(target)).find((c) => c.text === 'When?')?.createdAt).toBe(Date.parse('2026-12-23T04:23:11Z'));
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('splits a run when the quote starts or ends mid-run, without disturbing another comment on the same sentence', async () => {
    await withDocx(BRIEF, async (target) => {
      const r = await add(target, '30%');
      if (!r.ok) throw new Error('add failed');
      const comments = await readSaved(target);
      const added = comments.find((c) => c.id === r.id)!;
      if (added.selector.kind !== 'text') throw new Error('text selector expected');
      expect(added.selector.selector).toMatchObject({ exact: '30%' });
      expect(added.selector.selector.prefix).toContain('Move');
      expect(added.selector.selector.suffix).toContain('of weekly');
      expect(quoteOf(comments.find((c) => c.id === 'w-0')!)).toBe(GOAL);
    });
  });

  it('can anchor across a paragraph break next to an existing range, and creates the comments part when the file had none', async () => {
    await withDocx('spanning-comment.docx', async (target) => {
      const r = await add(target, 'half \nsecond');
      if (!r.ok) throw new Error('add failed');
      const comments = await readSaved(target);
      expect(comments).toHaveLength(2);
      expect(quoteOf(comments.find((c) => c.id === r.id)!)).toBe('half \nsecond');
      expect(quoteOf(comments.find((c) => c.id === 'w-5')!)).toBe('first half \nsecond half.');
    });
    await withDocx('no-comments.docx', async (target) => {
      expect(await JSZip.loadAsync(await readFile(target)).then((z) => z.file('word/comments.xml'))).toBeNull();
      const r = await addDocxComment({ absolutePath: target, path: P, selector: textSelector('Nothing here has ever been commented on.'), text: 'First one.', author: 'assistant' });
      expect(r.ok).toBe(true);
      // WHY all three: Word ignores a comments part that has no content-type override or no relationship pointing at it.
      expect(await part(target, '[Content_Types].xml')).toContain('/word/comments.xml');
      expect(await part(target, 'word/_rels/document.xml.rels')).toContain('comments.xml');
      expect(await readSaved(target)).toMatchObject([{ author: 'person:Assistant', text: 'First one.' }]);
    });
  });

  it('mints the next id from the highest existing id, not from a count', async () => {
    await withDocx(await docxWithGappedIds(), async (target) => {
      const r = await add(target, 'A brand new sentence with nothing commented yet.');
      expect(r).toMatchObject({ ok: true, id: 'w-8' });
    });
  });

  it('refuses a quote that is not in the document, or a spreadsheet-style cell target, leaving the file untouched', async () => {
    await withDocx(BRIEF, async (target) => {
      const before = await readFile(target);
      expect(await add(target, 'this text does not exist anywhere in the document')).toEqual({ ok: false, error: 'selector-not-found' });
      const cell = await addDocxComment({ absolutePath: target, path: P, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } }, text: 'x', author: 'user' });
      expect(cell).toEqual({ ok: false, error: 'invalid-selector' });
      expect(await readFile(target)).toEqual(before);
    });
  });

  it('drops invisible control characters from comments and replies (reporting what was saved) but keeps tabs and line breaks', async () => {
    await withDocx(BRIEF, async (target) => {
      const added = await add(target, MARKETING, 'before\x01\x02\x1Fafter');
      expect(added).toEqual({ ok: true, id: expect.any(String), text: 'beforeafter' });
      const reply = await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-0', text: 'x\x00y' });
      expect(reply).toEqual({ ok: true, reply: { id: expect.any(String), author: 'user', text: 'xy', createdAt: expect.any(Number) } });
      expect(await editDocxComment({ absolutePath: target, ...OPEN, id: 'w-1', text: 'e\x01d' })).toEqual({ ok: true, text: 'ed' });
      const rid = (await readSaved(target)).find((c) => c.id === 'w-1')!.replies[0].id;
      expect(await editDocxReply({ absolutePath: target, ...OPEN, id: 'w-1', replyId: rid, text: 'r\x02s' })).toMatchObject({ ok: true, reply: { text: 'rs' } });
      const spaced = await add(target, GOAL.slice(0, 20), 'line one\nline two\ttabbed\rcr');
      expect(spaced).toMatchObject({ ok: true, text: 'line one\nline two\ttabbed\rcr' });
      expect((await readSaved(target)).find((c) => added.ok && c.id === added.id)?.text).toBe('beforeafter');
    });
  });
});

describe('replying, resolving, moving, editing and deleting', () => {
  it('adds a reply after the existing one, answering with the reply as the caller wrote it', async () => {
    await withDocx(BRIEF, async (target) => {
      const r = await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-1', text: 'Sounds good, thanks both.' });
      // WHY author stays 'user': the app swaps its optimistic entry for this one in place, so the id/author must match what it showed.
      expect(r).toEqual({ ok: true, reply: { id: 'w-1-r2', author: 'user', text: 'Sounds good, thanks both.', createdAt: expect.any(Number) } });
      const thread = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(thread.replies).toHaveLength(2);
      expect(thread.replies[0]).toMatchObject({ author: 'person:Marcus Lee' });
      expect(thread.replies[1]).toMatchObject({ author: 'person:You', id: 'w-1-r2' });
    });
  });

  it('resolves and reopens (creating the extended part if needed) and never duplicates an entry on repeat', async () => {
    await withDocx('spanning-comment.docx', async (target) => {
      expect(await JSZip.loadAsync(await readFile(target)).then((z) => z.file('word/commentsExtended.xml'))).toBeNull();
      expect(await resolveDocxComment({ absolutePath: target, ...OPEN, id: 'w-5' })).toEqual({ ok: true });
      expect((await readSaved(target))[0].resolved).toBe(true);
      expect(await reopenDocxComment({ absolutePath: target, ...OPEN, id: 'w-5' })).toEqual({ ok: true });
      expect((await readSaved(target))[0].resolved).toBe(false);
    });
    await withDocx(BRIEF, async (target) => {
      await reopenDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' });
      await resolveDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' });
      expect(((await part(target, 'word/commentsExtended.xml')).match(/w15:paraId="10000000"/g) ?? []).length).toBe(1);
      const comments = await readSaved(target);
      expect(comments.find((c) => c.id === 'w-0')?.resolved).toBe(true);
      expect(comments.find((c) => c.id === 'w-1')).toMatchObject({ resolved: false, replies: [expect.anything()] });
    });
  });

  it('moves a comment to new text: the old anchor is gone, the new one resolves, id/replies/state carry over', async () => {
    await withDocx(BRIEF, async (target) => {
      const dest = 'Keep support tickets about the update below 200 per week.';
      expect(await moveDocxComment({ absolutePath: target, ...OPEN, id: 'w-1', newSelector: textSelector(dest) })).toEqual({ ok: true });
      const xml = await part(target, 'word/document.xml');
      for (const m of ['commentRangeStart', 'commentRangeEnd', 'commentReference']) {
        expect((xml.match(new RegExp(`w:${m} w:id="1"`, 'g')) ?? []).length).toBe(1);
      }
      expect(xml).not.toMatch(/Beta opens to 500 customers[\s\S]{0,80}w:id="1"/);
      const moved = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(quoteOf(moved)).toBe(dest);
      expect(moved.replies).toHaveLength(1);
      expect(moved.resolved).toBe(false);
    });
  });

  it('refuses a move to text that is not there, leaving the file byte-identical (never a silent delete)', async () => {
    await withDocx(BRIEF, async (target) => {
      const before = await readFile(target);
      expect(await moveDocxComment({ absolutePath: target, ...OPEN, id: 'w-1', newSelector: textSelector('nowhere in the document') })).toEqual({ ok: false, error: 'selector-not-found' });
      expect(await readFile(target)).toEqual(before);
    });
  });

  it('edits a comment or one reply in place: only the text changes, author, date, anchor and replies stay', async () => {
    await withDocx(BRIEF, async (target) => {
      const before = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(await editDocxComment({ absolutePath: target, ...OPEN, id: 'w-1', text: 'Rewritten note.' })).toEqual({ ok: true, text: 'Rewritten note.' });
      let after = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(after).toMatchObject({ text: 'Rewritten note.', author: before.author, createdAt: before.createdAt, selector: before.selector, replies: before.replies });
      expect(((await part(target, 'word/document.xml')).match(/w:commentRangeStart w:id="1"/g) ?? []).length).toBe(1);

      const reply = before.replies[0];
      const r = await editDocxReply({ absolutePath: target, ...OPEN, id: 'w-1', replyId: reply.id, text: 'Edited reply.' });
      expect(r).toEqual({ ok: true, reply: { id: reply.id, author: reply.author, text: 'Edited reply.', createdAt: reply.createdAt } });
      after = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(after.text).toBe('Rewritten note.');
      expect(after.replies).toEqual([{ ...reply, text: 'Edited reply.' }]);
    });
  });

  it('deletes a whole thread (comment, reply and both anchors) and leaves a file Word still opens', async () => {
    await withDocx(BRIEF, async (target) => {
      expect(await deleteDocxComment({ absolutePath: target, ...OPEN, id: 'w-1' })).toEqual({ ok: true });
      const comments = await readSaved(target);
      expect(comments.map((c) => c.id)).toEqual(['w-0']);
      const xml = await part(target, 'word/document.xml');
      expect(xml).not.toMatch(/w:id="1"/);
      // The same sanity a real Word open applies: every r:id used resolves in the rels part, and comments.xml keeps its content type.
      const rels = new Set(Array.from((await part(target, 'word/_rels/document.xml.rels')).matchAll(/Id="([^"]+)"/g)).map((m) => m[1]));
      for (const m of xml.matchAll(/r:id="([^"]+)"/g)) expect(rels.has(m[1])).toBe(true);
      expect(await part(target, '[Content_Types].xml')).toContain('/word/comments.xml');
    });
    await withDocx(BRIEF, async (target) => {
      expect(await deleteDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' })).toEqual({ ok: true });
      expect((await readSaved(target)).map((c) => c.id)).toEqual(['w-1']);
    });
  });

  it('deletes just one reply, keeping the root comment and its anchor', async () => {
    await withDocx(BRIEF, async (target) => {
      const reply = (await readSaved(target)).find((c) => c.id === 'w-1')!.replies[0];
      expect(await deleteDocxReply({ absolutePath: target, ...OPEN, id: 'w-1', replyId: reply.id })).toEqual({ ok: true });
      const root = (await readSaved(target)).find((c) => c.id === 'w-1')!;
      expect(root.replies).toHaveLength(0);
      expect(((await part(target, 'word/document.xml')).match(/w:commentRangeStart w:id="1"/g) ?? []).length).toBe(1);
    });
  });

  it('removes the anchors of a reply written by real Word, whether the thread or only the reply is deleted', async () => {
    await withDocx(await docxWithWordMadeReply(), async (target) => {
      expect(await deleteDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' })).toEqual({ ok: true });
      const xml = await part(target, 'word/document.xml');
      expect(xml).not.toMatch(/commentRangeStart|commentRangeEnd|commentReference/);
      expect(xml).toContain('Anchored text.');
    });
    await withDocx(await docxWithWordMadeReply(), async (target) => {
      const replyId = (await readSaved(target)).find((c) => c.id === 'w-0')!.replies[0].id;
      expect(await deleteDocxReply({ absolutePath: target, ...OPEN, id: 'w-0', replyId })).toEqual({ ok: true });
      const xml = await part(target, 'word/document.xml');
      expect(xml).not.toMatch(/w:id="1"/);
      expect(xml).toMatch(/commentRangeStart w:id="0"/);
      expect(xml).toMatch(/commentReference w:id="0"/);
    });
  });

  it('answers "comment not found" for an unknown id or reply on every operation, leaving the file byte-identical', async () => {
    const ops: Array<(t: string) => Promise<unknown>> = [
      (t) => replyToDocxComment({ absolutePath: t, ...OPEN, id: 'w-999', text: 'x' }),
      (t) => resolveDocxComment({ absolutePath: t, ...OPEN, id: 'w-999' }),
      (t) => moveDocxComment({ absolutePath: t, ...OPEN, id: 'w-999', newSelector: textSelector('Keep support tickets') }),
      (t) => editDocxComment({ absolutePath: t, ...OPEN, id: 'w-999', text: 'x' }),
      (t) => editDocxReply({ absolutePath: t, ...OPEN, id: 'w-1', replyId: 'w-1-r9', text: 'x' }),
      (t) => deleteDocxComment({ absolutePath: t, ...OPEN, id: 'w-999' }),
      (t) => deleteDocxReply({ absolutePath: t, ...OPEN, id: 'w-1', replyId: 'w-1-r9' }),
    ];
    await withDocx(BRIEF, async (target) => {
      const before = await readFile(target);
      for (const op of ops) expect(await op(target)).toEqual({ ok: false, error: 'comment-not-found' });
      expect(await readFile(target)).toEqual(before);
    });
  });

  it('keeps two simultaneous adds on one file, each with its own id', async () => {
    await withDocx(BRIEF, async (target) => {
      const [a, b] = await Promise.all([
        add(target, MARKETING, 'First concurrent comment.'),
        add(target, 'The payment screen has not been tested on older Android phones.', 'Second concurrent comment.'),
      ]);
      if (!a.ok || !b.ok) throw new Error('add failed');
      expect(a.id).not.toBe(b.id);
      const texts = (await readSaved(target)).map((c) => c.text);
      expect(texts).toHaveLength(4);
      expect(texts).toEqual(expect.arrayContaining(['First concurrent comment.', 'Second concurrent comment.']));
    });
  });
});

describe('editing a file that came from real Word 365', () => {
  const PARTS = ['word/document.xml', 'word/comments.xml', '[Content_Types].xml', 'word/_rels/document.xml.rels'];
  const snapshot = async (t: string) => Object.fromEntries(await Promise.all(PARTS.map(async (n) => [n, await part(t, n)])));
  const QUOTE = 'look strong across every region';

  it('adds a comment despite an unrelated dangling hyperlink, which stays exactly as it was', async () => {
    await withDocx('word365-realistic.docx', async (target) => {
      const link = '<w:hyperlink r:id="rId99"><w:r><w:t xml:space="preserve">External reference</w:t></w:r></w:hyperlink>';
      expect(await part(target, 'word/document.xml')).toContain(link);
      expect((await add(target, QUOTE)).ok).toBe(true);
      expect(await part(target, 'word/document.xml')).toContain(link);
    });
  });

  it('changes only the parts an operation needs; everything else is byte-identical', async () => {
    const cases: Array<[string, (t: string) => Promise<{ ok: boolean }>, string[]]> = [
      ['resolve', (t) => resolveDocxComment({ absolutePath: t, ...OPEN, id: 'w-0' }), ['word/document.xml', 'word/comments.xml', '[Content_Types].xml', 'word/_rels/document.xml.rels']],
      ['reply', (t) => replyToDocxComment({ absolutePath: t, ...OPEN, id: 'w-0', text: 'Broken out by region.' }), ['word/document.xml', '[Content_Types].xml', 'word/_rels/document.xml.rels']],
      ['add', (t) => add(t, QUOTE), ['[Content_Types].xml', 'word/_rels/document.xml.rels']],
    ];
    for (const [name, op, same] of cases) {
      await withDocx('word365-realistic.docx', async (target) => {
        const before = await snapshot(target);
        expect((await op(target)).ok, name).toBe(true);
        const after = await snapshot(target);
        for (const n of same) expect(after[n], `${name}: ${n}`).toBe(before[n]);
      });
    }
    await withDocx('word365-realistic.docx', async (target) => {
      await resolveDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' });
      expect(await part(target, 'word/commentsExtended.xml')).toContain('w15:done="1"');
      const mid = await snapshot(target);
      await reopenDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' });
      expect(await part(target, 'word/commentsExtended.xml')).toContain('w15:done="0"');
      expect(await snapshot(target)).toEqual(mid);
    });
  });

  it('on a whole-run quote, an add differs from the original only by the three marker pieces', async () => {
    await withDocx('word365-realistic.docx', async (target) => {
      const before = await part(target, 'word/document.xml');
      const r = await add(target, 'The results look strong across every region this cycle, well ahead of plan.');
      if (!r.ok) throw new Error('add failed');
      const id = r.id.slice(2);
      const stripped = (await part(target, 'word/document.xml'))
        .replace(`<w:commentRangeStart w:id="${id}"/>`, '').replace(`<w:commentRangeEnd w:id="${id}"/>`, '')
        .replace(`<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`, '');
      expect(stripped).toBe(before);
    });
  });

  it('keeps Word\'s revision stamps on every piece when a quote splits a run', async () => {
    await withDocx('word365-realistic.docx', async (target) => {
      expect((await add(target, QUOTE)).ok).toBe(true);
      const runs = (await part(target, 'word/document.xml')).match(/<w:r\b[^>]*>/g) ?? [];
      expect(runs.filter((t) => attr(t, 'w:rsidR') === '00CC5678')).toHaveLength(3); // before / quote / after
      expect(runs.filter((t) => attr(t, 'w:rsidRDefault') === '00CC5678')).toHaveLength(3);
    });
  });

  it('removes a deleted reply, then a deleted thread, from the resolved, id and extensible parts too', async () => {
    const count = async (t: string) => [
      selfClosingTags(await part(t, 'word/commentsExtended.xml'), 'w15:commentEx').length,
      selfClosingTags(await part(t, 'word/commentsIds.xml'), 'w16cid:commentId').length,
      selfClosingTags(await part(t, 'word/commentsExtensible.xml'), 'w16cex:commentExtensible').length,
    ];
    await withDocx('word365-realistic.docx', async (target) => {
      await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-0', text: 'More.' });
      expect(await count(target)).toEqual([2, 2, 2]);
      const replyId = (await readSaved(target))[0].replies[0].id;
      expect(await deleteDocxReply({ absolutePath: target, ...OPEN, id: 'w-0', replyId })).toEqual({ ok: true });
      expect(await count(target)).toEqual([1, 1, 1]);
      await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-0', text: 'Again.' });
      expect(await deleteDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' })).toEqual({ ok: true });
      expect(await count(target)).toEqual([0, 0, 0]);
    });
  });

  it('keeps the id and extensible parts consistent for an add and a reply, and never creates them when the file had none', async () => {
    await withDocx('word365-realistic.docx', async (target) => {
      const r = await add(target, QUOTE);
      if (!r.ok) throw new Error('add failed');
      const para = attr(findCommentBlock(await part(target, 'word/comments.xml'), r.id.slice(2))!, 'w14:paraId');
      expect(para).not.toBeNull();
      const ids = selfClosingTags(await part(target, 'word/commentsIds.xml'), 'w16cid:commentId');
      const ext = selfClosingTags(await part(target, 'word/commentsExtensible.xml'), 'w16cex:commentExtensible');
      expect(ids).toHaveLength(2);
      expect(ids.some((t) => attr(t, 'w16cid:paraId') === 'AAAA0001' && attr(t, 'w16cid:durableId') === '00000001')).toBe(true);
      const durable = attr(ids.find((t) => attr(t, 'w16cid:paraId') === para)!, 'w16cid:durableId');
      expect(durable).not.toBe('00000001');
      expect(ext).toHaveLength(2);
      const mine = ext.find((t) => attr(t, 'w16cex:durableId') === durable)!; // the SAME durable id links both new entries
      expect(attr(mine, 'w16cex:dateUtc')).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      expect((await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-0', text: 'More.' })).ok).toBe(true);
      expect(selfClosingTags(await part(target, 'word/commentsIds.xml'), 'w16cid:commentId')).toHaveLength(3);
      expect(selfClosingTags(await part(target, 'word/commentsExtensible.xml'), 'w16cex:commentExtensible')).toHaveLength(3);
    });
    await withDocx(BRIEF, async (target) => {
      expect((await add(target, 'Keep support tickets about the update below 200 per week.')).ok).toBe(true);
      const zip = await JSZip.loadAsync(await readFile(target));
      expect(zip.file('word/commentsIds.xml')).toBeNull();
      expect(zip.file('word/commentsExtensible.xml')).toBeNull();
    });
  });
});

describe('splitting runs and unusual files', () => {
  const tokens = async (inner: string, quote: string) => withDocx(await docxWithParagraph(inner), async (target) => {
    expect((await add(target, quote)).ok).toBe(true);
    return paragraphTokens(await part(target, 'word/document.xml'));
  });
  const MARK = ['commentRangeStart', 'commentRangeEnd', 'commentReference'] as const;

  it('keeps every tab, line break and picture in a run that a quote splits', async () => {
    expect(await tokens('<w:r><w:tab/><w:t>Alpha beta</w:t></w:r>', 'lph'))
      .toEqual(['tab', '"A"', MARK[0], '"lph"', MARK[1], MARK[2], '"a beta"']);
    expect(await tokens('<w:r><w:t>Before</w:t><w:br/><w:drawing/><w:t>After text</w:t></w:r>', 'ter te'))
      .toEqual(['"Before"', 'br', 'drawing', '"Af"', MARK[0], '"ter te"', MARK[1], MARK[2], '"xt"']);
  });

  it('can quote across a tab inside one run, and reads the quote back whole', async () => {
    await withDocx(await docxWithParagraph('<w:r><w:t>Hello</w:t><w:tab/><w:t>World</w:t></w:r>'), async (target) => {
      expect((await add(target, 'llo\tWo')).ok).toBe(true);
      expect(paragraphTokens(await part(target, 'word/document.xml')))
        .toEqual(['"He"', MARK[0], '"llo"', 'tab', '"Wo"', MARK[1], MARK[2], '"rld"']);
      expect((await readSaved(target)).map(quoteOf)).toEqual(['llo\tWo']);
    });
  });

  it('does not treat a tab-stop setting in the paragraph properties as a tab character', async () => {
    const inner = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Plain words</w:t></w:r>';
    await withDocx(await docxWithParagraph(inner), async (target) => {
      expect((await add(target, 'Plain')).ok).toBe(true);
      expect(await part(target, 'word/document.xml')).toMatch(/<\/w:pPr><w:commentRangeStart w:id="0"\/>/);
      const c = (await readSaved(target))[0];
      expect(c.selector.kind === 'text' && c.selector.selector.prefix).toBe('');
    });
  });

  it('declares the w14 namespace on a comments part from another producer, and rolls back output using an undeclared prefix', async () => {
    const body = '<w:r><w:t>Some text here</w:t></w:r>';
    await withDocx(await docxWithParagraph(body, { commentsRootAttrs: 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' }), async (target) => {
      expect((await add(target, 'text')).ok).toBe(true);
      const xml = await part(target, 'word/comments.xml');
      expect(xml).toMatch(/<w:comments\b[^>]*xmlns:w14=/);
      expect(xml).toContain('w14:paraId=');
    });
    await withDocx(await docxWithParagraph(body), async (target) => {
      const before = await readFile(target);
      const result = await writeDocxMutation(target, async (current) => {
        const zip = await JSZip.loadAsync(current);
        const xml = await zip.file('word/comments.xml')!.async('string');
        zip.file('word/comments.xml', xml.replace('</w:comments>', '<w:comment w:id="0"><w:p w99:paraId="1"/></w:comment></w:comments>'));
        return { ok: true, bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) };
      }, async () => true); // the format's own check would have passed it
      expect(result).toEqual({ ok: false, error: 'verify-failed' });
      expect(await readFile(target)).toEqual(before);
    });
  });

  it('keeps big untouched parts compressed in the saved file', async () => {
    const big = { name: 'word/media/big.txt', body: 'lorem ipsum dolor sit amet '.repeat(100_000) }; // ~2.7 MB, packs to a few KB
    const bytes = await docxWithParagraph('<w:r><w:t>Some text here</w:t></w:r>', { extra: big });
    await withDocx(bytes, async (target) => {
      expect((await add(target, 'text')).ok).toBe(true);
      expect((await readFile(target)).length).toBeLessThan(bytes.length + 4096);
    });
  });

  it('refuses a write whose part inflates past the ceiling despite a small declared size, leaving the file as it was', async () => {
    const fixture = await JSZip.loadAsync(await loadFixture(BRIEF));
    const parts: Record<string, string> = {};
    for (const n of Object.keys(fixture.files)) if (!fixture.files[n].dir) parts[n] = await fixture.file(n)!.async('string');
    delete parts['word/commentsIds.xml']; // only the write path reads it; that is where the bomb sits
    const bytes = await buildRealZipBomb(parts, 'word/commentsIds.xml', 201 * 1024 * 1024);
    await withDocx(bytes, async (target) => {
      expect(await deleteDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' })).toEqual({ ok: false, error: 'archive-too-large' });
      expect(await readFile(target)).toEqual(bytes);
    });
  }, REAL_ZIP_BOMB_BUDGET_MS);
});

describe('refusing and protecting the file while saving', () => {
  it('refuses while Word or LibreOffice has the file open, before making a backup, and works once it is closed', async () => {
    await withDocx(BRIEF, async (target, dir) => {
      const before = await readFile(target);
      const owner = join(dir, `~$${basename(target)}`);
      await writeFile(owner, 'destin');
      expect(await add(target, 'Marketing emails go out')).toEqual({ ok: false, error: 'file-open-elsewhere' });
      expect(await exists(backupPathFor(target, DOCX_BACKUP_SUFFIX))).toBe(false);
      expect(await readFile(target)).toEqual(before);
      await rm(owner);
      expect(await resolveDocxComment({ absolutePath: target, ...OPEN, id: 'w-0' })).toEqual({ ok: true });
    });
    await withDocx(BRIEF, async (target, dir) => {
      await writeFile(join(dir, `.~lock.${basename(target)}#`), ',destin,localhost,01-01-2026 00:00,file:///home/destin;');
      expect(await replyToDocxComment({ absolutePath: target, ...OPEN, id: 'w-0', text: 'x' })).toEqual({ ok: false, error: 'file-open-elsewhere' });
    });
  });

  it.each([
    ['Report2024.docx', '~$port2024.docx'],
    ['Minutes.docx', '~$nutes.docx'],
    ['Budget.docx', '~$Budget.docx'],
  ])('knows Word shortens its owner file name for long names: %s is held by %s', async (name, owner) => {
    const bytes = await docxWithParagraph('<w:r><w:t>Some text here</w:t></w:r>');
    await withDocx(bytes, async (target, dir) => {
      await writeFile(join(dir, owner), 'destin');
      expect(await add(target, 'text')).toEqual({ ok: false, error: 'file-open-elsewhere' });
      expect(await readFile(target)).toEqual(bytes);
    }, name);
  });

  it('puts the original back when the check after saving fails, even if the backup vanished, and keeps one rolling backup after success', async () => {
    const grow = async (bytes: Buffer) => ({ ok: true as const, bytes: Buffer.concat([bytes, Buffer.from([0])]) });
    await withDocx(BRIEF, async (target) => {
      const before = await readFile(target);
      const backup = backupPathFor(target, DOCX_BACKUP_SUFFIX);
      expect(await writeDocxMutation(target, grow, async () => false)).toEqual({ ok: false, error: 'verify-failed' });
      expect(await readFile(target)).toEqual(before);
      expect(await readFile(backup)).toEqual(before); // the backup stays as the standing safety copy
      // WHY: a backup on another drive cannot be renamed over the file, so the restore must not depend on it.
      const result = await writeDocxMutation(target, grow, async () => { await rm(backup, { force: true }); return false; });
      expect(result).toEqual({ ok: false, error: 'verify-failed' });
      expect(await readFile(target)).toEqual(before);
    });
    await withDocx(BRIEF, async (target) => {
      const backup = backupPathFor(target, DOCX_BACKUP_SUFFIX);
      const first = await readFile(target);
      let during = false;
      expect(await writeDocxMutation(target, async (b) => ({ ok: true, bytes: Buffer.from(b) }), async () => { during = await exists(backup); return true; })).toEqual({ ok: true });
      expect(during).toBe(true);
      expect(await readFile(backup)).toEqual(first);
      const second = await readFile(target);
      await writeDocxMutation(target, grow, async () => true);
      expect(backupPathFor(target, DOCX_BACKUP_SUFFIX)).toBe(backup);
      expect(await readFile(backup)).toEqual(second); // rolled forward to the latest pre-write bytes
      expect(dirname(backup)).not.toBe(dirname(target)); // never beside the document (git / cloud-sync folders)
    });
  });
});
