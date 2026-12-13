// Comments inside Excel (.xlsx) files, end to end through the real reader and writer
// (src/main/doc-comments/xlsx-comments.ts): reading real Excel-365 and Google-Sheets files, then every change a person
// can make to a comment and what the saved workbook must look like afterwards (still opens in Excel, nothing else
// rewritten, genuine Notes never surfaced or touched). Recorded workbooks and hand-built ones come from
// tests/helpers/spreadsheet-comments-rig.ts. No renderer or DOM is involved.
import { describe, it, expect } from 'vitest';
import { readFile, writeFile } from 'fs/promises';
import JSZip from 'jszip';
import {
  readXlsxComments, replyToXlsxComment, resolveXlsxComment, reopenXlsxComment, moveXlsxComment, editXlsxComment,
  editXlsxReply, deleteXlsxComment, deleteXlsxReply,
} from '../src/main/doc-comments/xlsx-comments';
import { backupPathFor } from '../src/main/doc-comments/write-pipeline';
import { buildDeclaredOversizeZip, corruptLocalFileData } from './fixtures/doc-comments/oversized-zip';
import {
  DOCLING, ELDEN, KITCHEN_SINK, NOTES_ONLY, CHARTSHEET, EXTLST, ID_VECTORS, SORCERIES, XML, NS_MAIN, NS_R,
  cellSelector, withXlsx, parseXml, elByTag, partOf, rewritePart, zipEntryNames, assertOnlyThesePartsChanged,
  assertStructurallyOpenable, assertOpensInLibreOffice, buildMinimalXlsx, emptyWorkbook, commentsOf, cellOf, threadAt, add,
  type Comment,
} from './helpers/spreadsheet-comments-rig';

const NO_SUCH_ID = 'xt-1-Z99-00000000-0000-0000-0000-000000000000';
const P = 'd.xlsx';
const on = (target: string, path = P) => ({ absolutePath: target, path });

describe('reading comments from an Excel file', () => {
  it('shows an Excel-365 file: a reply on F7, a lone comment on G12, and never the genuine Notes on A1/B2', async () => {
    const cs = await commentsOf(DOCLING, 'docling-xlsx-comments.xlsx');
    expect(cs.map(cellOf).sort()).toEqual(['F7', 'G12']);
    const f7 = cs.find((c) => cellOf(c) === 'F7')!;
    expect(f7).toMatchObject({ text: 'Minimum number of saltwater ducks', author: 'person:Jane Smith (JS)', resolved: false });
    expect(f7.replies).toHaveLength(1);
    expect(f7.replies[0]).toMatchObject({ text: 'I never thought it would be so low', author: 'person:Marcus Sterling (MS)' });
    expect(f7.id).toMatch(/^xt-\d+-F7-04C1C54B-2744-A647-93D1-A99C27C7EFDC$/i);
    expect(cs.find((c) => cellOf(c) === 'G12')).toMatchObject({ text: 'Maximum number of ducks', replies: [], resolved: false });
    // a single-sheet workbook names no sheet on the selector
    for (const c of cs) if (c.selector.kind === 'cell') expect(c.selector.selector.sheet).toBeUndefined();
  });

  it('shows a Google-Sheets export (differently-prefixed XML): five separate threads on one cell, resolved state and replies in order', async () => {
    const cs = await commentsOf(ELDEN, 'elden.xlsx');
    expect(cs.length).toBeGreaterThan(0); // a literal-tag walk would silently read ZERO from this file
    for (const c of cs) expect(c.id).toMatch(/^xt-\d+-[A-Z]+\d+-[0-9a-f-]{36}$/i);
    const atB19 = cs.filter((c) => cellOf(c) === 'B19');
    expect(atB19).toHaveLength(5);
    expect(new Set(atB19.map((c) => c.id)).size).toBe(5);
    expect(atB19.every((c) => c.resolved)).toBe(true);
    if (atB19[0].selector.kind === 'cell') expect(atB19[0].selector.selector.sheet).toBeTruthy();
    expect(atB19.find((c) => c.replies.length > 0)!.replies.map((r) => r.text)).toEqual([
      'Marked as resolved', "To whoever took the time to make this, You're a Gem!\nRe-opened", 'Thank you kind sir!\nMarked as resolved',
    ]);
    expect(cs.find((c) => cellOf(c) === 'C56')?.resolved).toBe(false);
  });

  it('shows nothing for a Notes-only workbook and survives a chart sheet; its id format matches the Android port\'s test vectors', async () => {
    expect(await commentsOf(NOTES_ONLY, 'reports/q3-sales-by-rep.xlsx')).toEqual([]);
    expect((await readXlsxComments(await readFile(CHARTSHEET), 'chartsheet-workbook.xlsx')).ok).toBe(true);
    const { vectors } = JSON.parse(await readFile(ID_VECTORS, 'utf8')) as { vectors: Array<{ case: string; input: string; sheetId: number; cell: string; guid: string }> };
    expect(vectors.length).toBeGreaterThanOrEqual(5);
    for (const v of vectors) {
      const m = /^xt-(\d+)-([^-]+)-(.+)$/.exec(v.input);
      expect(m, `vector "${v.case}" failed to parse`).not.toBeNull();
      expect([Number.parseInt(m![1], 10), m![2], m![3]]).toEqual([v.sheetId, v.cell, v.guid]);
    }
  });

  it('refuses files it cannot trust, saying which problem it is, and stops at a ceiling on the number of comments', async () => {
    const lying = await buildDeclaredOversizeZip({ 'xl/workbook.xml': '<workbook/>', '[Content_Types].xml': '<Types/>' }, 'xl/workbook.xml', 500 * 1024 * 1024);
    expect(await readXlsxComments(lying, 'bomb.xlsx')).toEqual({ ok: false, error: 'archive-too-large' });
    // WHY: a damaged entry has nothing to do with size and must not read as "too large".
    const damaged = corruptLocalFileData(await readFile(DOCLING), 'xl/persons/person.xml');
    expect(await readXlsxComments(damaged, P)).toEqual({ ok: false, error: 'invalid-xlsx' });

    const MAX_COMMENT_RECORDS = 20000; // mirrors xlsx-comments.ts
    const manyThreads = (n: number) => {
      const elements = Array.from({ length: n }, (_, i) =>
        `<threadedComment ref="A1" dT="2026-01-01T00:00:00.00" personId="{00000000-0000-0000-0000-000000000000}" id="{${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000}"><text>x</text></threadedComment>`).join('');
      return buildMinimalXlsx(`${XML}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_R}"><sheetData><row r="1"><c r="A1"/></row></sheetData></worksheet>`, {
        'xl/worksheets/_rels/sheet1.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/></Relationships>`,
        'xl/threadedComments/threadedComment1.xml': `${XML}<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments" xmlns:x="${NS_MAIN}">${elements}</ThreadedComments>`,
      });
    };
    expect(await readXlsxComments(await manyThreads(MAX_COMMENT_RECORDS + 1), 'huge.xlsx')).toEqual({ ok: false, error: 'too-many-comments' });
    expect((await readXlsxComments(await manyThreads(MAX_COMMENT_RECORDS), 'at-limit.xlsx')).ok).toBe(true);
  });
});

describe('adding a comment to a cell', () => {
  it('adds a thread that reads back and opens in Excel, changing only the parts that must change and leaving Notes and the backup right', async () => {
    await withXlsx(DOCLING, async (target) => {
      const before = await readFile(target);
      const notes = async () => {
        const doc = parseXml(await partOf(target, 'xl/comments1.xml'));
        return ['A1', 'B2'].map((ref) => elByTag(doc, 'comment').find((el: any) => el.getAttribute('ref') === ref).toString());
      };
      const notesBefore = await notes();
      const r = await add(target, 'C3', 'A brand new thread.', 'user', 'docling.xlsx');
      if (!r.ok) throw new Error('add failed');
      expect(r.id).toMatch(/^xt-\d+-C3-[0-9A-F-]{36}$/);
      const after = await readFile(target);
      expect((await commentsOf(after, 'docling.xlsx')).find((c) => c.id === r.id))
        .toMatchObject({ text: 'A brand new thread.', author: 'person:You', replies: [], resolved: false });
      await assertStructurallyOpenable(after);
      await assertOpensInLibreOffice(after);
      await assertOnlyThesePartsChanged(before, after, [
        'xl/worksheets/sheet1.xml', 'xl/worksheets/_rels/sheet1.xml.rels', 'xl/comments1.xml', 'xl/drawings/vmlDrawing1.vml',
        '[Content_Types].xml', 'xl/_rels/workbook.xml.rels', 'xl/persons/person.xml', 'xl/threadedComments/threadedComment1.xml',
      ]);
      expect(await notes()).toEqual(notesBefore); // genuine Notes byte-for-byte
      // a rolling backup sits at the documented hashed path
      expect(await readFile(backupPathFor(target, '.xlsx.bak')).catch(() => null)).not.toBeNull();
    });
  });

  it('refuses cells that already hold a Note or a thread (in an Excel file or a Google-Sheets one) but takes a free cell, keeping the file small', async () => {
    await withXlsx(DOCLING, async (target) => {
      expect(await add(target, 'A1', 'x', 'user', P)).toEqual({ ok: false, error: 'cell-has-note' });
      expect(await add(target, 'F7', 'x', 'user', P)).toEqual({ ok: false, error: 'cell-already-has-comment' });
    });
    await withXlsx(ELDEN, async (target) => {
      const before = await readFile(target);
      expect(await add(target, 'C4', 'x', 'user', 'elden.xlsx', 'Ashes of War List')).toEqual({ ok: false, error: 'cell-already-has-comment' });
      expect((await add(target, 'ZZ999', 'Brand new.', 'user', 'elden.xlsx', SORCERIES)).ok).toBe(true);
      await assertStructurallyOpenable(await readFile(target));
      expect((await readFile(target)).length).toBeLessThan(before.length * 1.1); // stays compressed
    });
  });

  it('reuses this app\'s person entry across writes, mints one per display name, and strips invisible control characters but keeps tabs and line breaks', async () => {
    await withXlsx(DOCLING, async (target) => {
      await add(target, 'C3', 'one');
      await add(target, 'D4', 'two');
      await add(target, 'E5', 'three', 'assistant');
      const mine = elByTag(parseXml(await partOf(target, 'xl/persons/person.xml')), 'person').filter((el: any) => el.getAttribute('providerId') === 'YouCoded');
      expect(mine.map((el: any) => el.getAttribute('displayName')).sort()).toEqual(['Assistant', 'You']); // "You" not duplicated
      expect(mine.find((el: any) => el.getAttribute('displayName') === 'You').getAttribute('userId')).toBeNull();

      // WHY strip instead of refuse: control characters arrive by paste, invisible to the person, so a refusal they cannot act on is worse.
      const added = await add(target, 'C6', 'before\x01\x02\x1Fafter');
      expect(added).toEqual({ ok: true, id: expect.any(String), text: 'beforeafter' });
      expect((await commentsOf(target)).find((c) => added.ok && c.id === added.id)?.text).toBe('beforeafter');
      const f7 = await threadAt(target, 'F7');
      expect(await replyToXlsxComment({ ...on(target), id: f7.id, text: 'x\x00y', author: 'user' }))
        .toEqual({ ok: true, reply: { id: expect.any(String), author: 'user', text: 'xy', createdAt: expect.any(Number) } });
      const kept = await add(target, 'C7', 'line one\nline two\ttabbed\rcr');
      expect(kept.ok && kept.text).toBe('line one\nline two\ttabbed\rcr');
    });
  });

  it('wires comments into unusual sheets correctly: before a table and an extension list, declaring a missing namespace, and touching nothing else in a LibreOffice workbook', async () => {
    // WHY: the schema puts <legacyDrawing> BEFORE <tableParts> and <extLst>; the opposite order made Excel report "a problem with some content".
    await withXlsx(EXTLST, async (target) => {
      await rewritePart(target, 'xl/worksheets/sheet1.xml', (x) => x.replace('<extLst>', '<tableParts count="0"/><extLst>'));
      expect((await add(target, 'A1', 'first comment on a sheet with a table', 'user', 'synthetic.xlsx')).ok).toBe(true);
      const sheetXml = await partOf(target, 'xl/worksheets/sheet1.xml');
      const order = ['<legacyDrawing', '<tableParts', '<extLst>'].map((tag) => sheetXml.indexOf(tag));
      expect(order.every((i) => i > -1)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });
    await withXlsx(await buildMinimalXlsx(`${XML}<worksheet xmlns="${NS_MAIN}"><sheetData><row r="1"><c r="A1"/></row></sheetData></worksheet>`), async (target) => {
      expect((await add(target, 'A1', 'x', 'user', 'minimal.xlsx')).ok).toBe(true);
      expect(await partOf(target, 'xl/worksheets/sheet1.xml')).toContain(`xmlns:r="${NS_R}"`);
      await assertStructurallyOpenable(await readFile(target));
    });
    await withXlsx(KITCHEN_SINK, async (target) => {
      const before = await readFile(target);
      expect((await add(target, 'A1', 'A brand new thread.', 'user', 'kitchen-sink.xlsx', 'Notes')).ok).toBe(true);
      const after = await readFile(target);
      // Only the "Notes" sheet's own parts may change, found through the workbook's own wiring.
      const beforeZip = await JSZip.loadAsync(before);
      const rId = elByTag(parseXml(await beforeZip.file('xl/workbook.xml')!.async('string')), 'sheet').find((el: any) => el.getAttribute('name') === 'Notes')!.getAttribute('r:id');
      const rel = elByTag(parseXml(await beforeZip.file('xl/_rels/workbook.xml.rels')!.async('string')), 'Relationship').find((el: any) => el.getAttribute('Id') === rId);
      const sheetPath = `xl/${rel!.getAttribute('Target')}`;
      await assertOnlyThesePartsChanged(before, after, [sheetPath, sheetPath.replace(/\/([^/]+)$/, '/_rels/$1.rels'), '[Content_Types].xml', 'xl/_rels/workbook.xml.rels']);
      await assertStructurallyOpenable(after);
      await assertOpensInLibreOffice(after);
    });
  });
});

describe('replying, resolving and reopening', () => {
  it('a reply attaches to the ROOT (never chained to another reply) and the legacy placeholder shows it in Excel\'s layout', async () => {
    await withXlsx(DOCLING, async (target) => {
      const f7 = await threadAt(target, 'F7');
      expect((await replyToXlsxComment({ ...on(target), id: f7.id, text: 'A second reply.', author: 'assistant' })).ok).toBe(true);
      const updated = (await commentsOf(target)).find((c) => c.id === f7.id);
      expect(updated?.replies).toHaveLength(2);
      expect(updated?.replies[1]).toMatchObject({ text: 'A second reply.', author: 'person:Assistant' });
      const tcs = elByTag(parseXml(await partOf(target, 'xl/threadedComments/threadedComment1.xml')), 'threadedComment').filter((el: any) => el.getAttribute('ref') === 'F7');
      const rootId = tcs.find((el: any) => !el.getAttribute('parentId')).getAttribute('id');
      const replies = tcs.filter((el: any) => el.getAttribute('parentId'));
      expect(replies).toHaveLength(2);
      for (const r of replies) expect(r.getAttribute('parentId')).toBe(rootId);

      const g12 = await threadAt(target, 'G12');
      await replyToXlsxComment({ ...on(target), id: g12.id, text: 'A reply.', author: 'user' });
      expect(await partOf(target, 'xl/comments1.xml')).toContain('Comment:\n    Maximum number of ducks\nReply:\n    A reply.');
    });
  });

  it('resolve marks the ROOT done without touching the placeholder; reopen REMOVES the mark rather than writing done="0"', async () => {
    await withXlsx(DOCLING, async (target) => {
      const placeholder = await partOf(target, 'xl/comments1.xml');
      const f7 = await threadAt(target, 'F7');
      expect((await resolveXlsxComment({ ...on(target), id: f7.id })).ok).toBe(true);
      expect((await commentsOf(target)).find((c) => c.id === f7.id)?.resolved).toBe(true);
      expect(await partOf(target, 'xl/comments1.xml')).toBe(placeholder);
      await reopenXlsxComment({ ...on(target), id: f7.id });
      const xml = await partOf(target, 'xl/threadedComments/threadedComment1.xml');
      const root = elByTag(parseXml(xml), 'threadedComment').find((el: any) => el.getAttribute('ref') === 'F7' && !el.getAttribute('parentId'));
      expect(root.getAttribute('done')).toBeNull();
      expect(xml).not.toContain('done="0"');
    });
  });

  it('reopening or deleting one of five threads on a cell never disturbs its siblings', async () => {
    for (const [name, op, victimGone] of [
      ['reopen', (t: string, v: Comment) => reopenXlsxComment({ ...on(t, 'elden.xlsx'), id: v.id }).then((r) => expect(r.ok).toBe(true)), false],
      ['delete', (t: string, v: Comment) => deleteXlsxComment({ ...on(t, 'elden.xlsx'), id: v.id }).then((r) => expect(r).toEqual({ ok: true })), true],
    ] as const) {
      await withXlsx(ELDEN, async (target) => {
        const atB19 = (await commentsOf(target, 'elden.xlsx')).filter((c) => cellOf(c) === 'B19');
        expect(atB19, name).toHaveLength(5);
        const [victim, ...others] = atB19;
        await op(target, victim);
        const after = await commentsOf(target, 'elden.xlsx');
        expect(after.some((c) => c.id === victim.id)).toBe(!victimGone);
        for (const o of others) {
          const now = after.find((c) => c.id === o.id);
          expect([now?.resolved, now?.text, now?.replies.map((r) => r.text)], name).toEqual([o.resolved, o.text, o.replies.map((r) => r.text)]);
        }
      });
    }
  });
});

describe('moving a comment to another cell', () => {
  it('the thread, its replies and its legacy entry follow to the new cell, the old cell is empty, and the returned id works at once', async () => {
    await withXlsx(DOCLING, async (target) => {
      const f7 = await threadAt(target, 'F7');
      const moved = await moveXlsxComment({ ...on(target), id: f7.id, newSelector: cellSelector('H20') });
      if (!moved.ok) throw new Error('move failed');
      const cs = await commentsOf(target);
      expect(cs.some((c) => cellOf(c) === 'F7')).toBe(false);
      const at = cs.find((c) => cellOf(c) === 'H20');
      expect(at).toMatchObject({ text: 'Minimum number of saltwater ducks' });
      expect(at?.replies.map((r) => r.text)).toEqual(['I never thought it would be so low']);
      const refs = elByTag(parseXml(await partOf(target, 'xl/comments1.xml')), 'comment').map((el: any) => el.getAttribute('ref'));
      expect(refs).not.toContain('F7');
      expect(refs).toContain('H20');
      expect(moved.id).toMatch(/^xt-\d+-H20-/); // embeds the new cell, so the next call skips the slow scan
      expect((await replyToXlsxComment({ ...on(target), id: moved.id, text: 'thanks', author: 'user' })).ok).toBe(true);

      // Occupied or Note cells refuse, telling the two apart.
      expect(await moveXlsxComment({ ...on(target), id: moved.id, newSelector: cellSelector('G12') })).toEqual({ ok: false, error: 'destination-cell-occupied' });
      expect(await moveXlsxComment({ ...on(target), id: moved.id, newSelector: cellSelector('A1') })).toEqual({ ok: false, error: 'cell-has-note' });
    });
  });

  it('keeps replies and resolved state exactly across sheets, and does not add a duplicate legacy author on each move', async () => {
    await withXlsx(ELDEN, async (target) => {
      const root = (await commentsOf(target, 'elden.xlsx')).find((c) => cellOf(c) === 'B19' && c.replies.length === 3)!;
      expect((await moveXlsxComment({ ...on(target, 'elden.xlsx'), id: root.id, newSelector: cellSelector('ZZ1', SORCERIES) })).ok).toBe(true);
      const moved = await threadAt(target, 'ZZ1', 'elden.xlsx');
      expect([moved.resolved, moved.text, moved.replies.map((r) => r.text)]).toEqual([root.resolved, root.text, root.replies.map((r) => r.text)]);
    });
    // WHY: move once minted a duplicate legacy <author> entry every time.
    await withXlsx(DOCLING, async (target) => {
      const authors = async () => elByTag(parseXml(await partOf(target, 'xl/comments1.xml')), 'author').length;
      const added = await add(target, 'C3');
      if (!added.ok) throw new Error('add failed');
      const n = await authors();
      const m1 = await moveXlsxComment({ ...on(target), id: added.id, newSelector: cellSelector('D4') });
      if (!m1.ok) throw new Error('move failed');
      expect((await moveXlsxComment({ ...on(target), id: m1.id, newSelector: cellSelector('E5') })).ok).toBe(true);
      expect(await authors()).toBe(n);
    });
  });
});

describe('editing and deleting', () => {
  it('editing changes only the text (author, date, cell and replies stay) and rewrites the placeholder; editing a reply leaves the root', async () => {
    await withXlsx(DOCLING, async (target) => {
      const f7 = await threadAt(target, 'F7');
      expect(await editXlsxComment({ ...on(target), id: f7.id, text: 'Rewritten root.' })).toEqual({ ok: true, text: 'Rewritten root.' });
      const edited = (await commentsOf(target)).find((c) => c.id === f7.id);
      expect(edited).toMatchObject({ text: 'Rewritten root.', author: f7.author, createdAt: f7.createdAt, selector: f7.selector });
      expect(edited?.replies.map((r) => r.text)).toEqual(f7.replies.map((r) => r.text));
      expect(await partOf(target, 'xl/comments1.xml')).toContain('Comment:\n    Rewritten root.');

      const reply = f7.replies[0];
      expect(await editXlsxReply({ ...on(target), id: f7.id, replyId: reply.id, text: 'Edited reply.' }))
        .toEqual({ ok: true, reply: { id: reply.id, author: reply.author, text: 'Edited reply.', createdAt: reply.createdAt } });
      const parent = (await commentsOf(target)).find((c) => c.id === f7.id);
      expect(parent?.text).toBe('Rewritten root.');
      expect(parent?.replies).toEqual([{ ...reply, text: 'Edited reply.' }]);
    });
  });

  it('deleting one reply keeps the root; deleting a thread takes its reply and placeholder but leaves G12 and the Notes', async () => {
    await withXlsx(DOCLING, async (target) => {
      const f7 = await threadAt(target, 'F7');
      expect(await deleteXlsxReply({ ...on(target), id: f7.id, replyId: f7.replies[0].id })).toEqual({ ok: true });
      const root = (await commentsOf(target)).find((c) => c.id === f7.id);
      expect(root?.replies).toHaveLength(0);
      expect(root?.text).toBe(f7.text);
      expect(await partOf(target, 'xl/comments1.xml')).not.toContain('Reply:');

      expect(await deleteXlsxComment({ ...on(target), id: f7.id })).toEqual({ ok: true });
      const cs = await commentsOf(target);
      expect(cs.some((c) => c.id === f7.id)).toBe(false);
      expect(cs.some((c) => cellOf(c) === 'G12')).toBe(true);
      await assertStructurallyOpenable(await readFile(target));
      const commentsXml = await partOf(target, 'xl/comments1.xml'); // others remain, so the parts must stay
      expect(commentsXml).not.toContain('F7');
      expect(commentsXml).toContain('A1');
    });
  });

  it("deleting a sheet's last comment removes the now-empty parts, links and <legacyDrawing>, leaving a workbook Excel opens", async () => {
    await withXlsx(await emptyWorkbook(), async (target) => {
      expect(await zipEntryNames(await readFile(target))).not.toContain('xl/comments1.xml');
      const added = await add(target, 'A1', 'only comment', 'user', 'fresh.xlsx');
      if (!added.ok) throw new Error('add failed');
      const parts = ['xl/comments1.xml', 'xl/drawings/vmlDrawing1.vml', 'xl/threadedComments/threadedComment1.xml'];
      for (const p of parts) expect(await zipEntryNames(await readFile(target))).toContain(p);

      expect(await deleteXlsxComment({ ...on(target, 'fresh.xlsx'), id: added.id })).toEqual({ ok: true });
      const finalBytes = await readFile(target);
      for (const p of parts) expect(await zipEntryNames(finalBytes)).not.toContain(p);
      expect(await partOf(target, 'xl/worksheets/sheet1.xml')).not.toContain('legacyDrawing');
      const rels = await partOf(target, 'xl/worksheets/_rels/sheet1.xml.rels');
      for (const p of ['comments1.xml', 'vmlDrawing1.vml', 'threadedComment1.xml']) expect(rels).not.toContain(p);
      const ct = await partOf(target, '[Content_Types].xml');
      expect(ct).not.toContain('/xl/comments1.xml');
      expect(ct).not.toContain('/xl/threadedComments/threadedComment1.xml');
      await assertStructurallyOpenable(finalBytes);
      await assertOpensInLibreOffice(finalBytes);
      expect(await readXlsxComments(finalBytes, 'fresh.xlsx')).toEqual({ ok: true, comments: [] });
    });
  });

  // A picture in the page header/footer is drawn through a second link of the same kind as the comments drawing; removing the
  // comments' own link must not take the picture's with it.
  it("deleting a sheet's last comment keeps a header or footer picture drawing", async () => {
    await withXlsx(await emptyWorkbook(), async (target) => {
      const added = await add(target, 'A1', 'only', 'user', 'hf.xlsx');
      if (!added.ok) throw new Error('add failed');
      const relsPart = 'xl/worksheets/_rels/sheet1.xml.rels';
      await rewritePart(target, relsPart, (x) => x.replace('</Relationships>', '<Relationship Id="rIdHF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawingHF1.vml"/></Relationships>'));
      const zip = await JSZip.loadAsync(await readFile(target));
      zip.file('xl/drawings/vmlDrawingHF1.vml', '<xml/>');
      await writeFile(target, await zip.generateAsync({ type: 'nodebuffer' }));
      await rewritePart(target, 'xl/worksheets/sheet1.xml', (x) => x.replace(/(<legacyDrawing [^>]*\/>)/, '$1<legacyDrawingHF r:id="rIdHF"/>'));
      expect(await partOf(target, 'xl/worksheets/sheet1.xml')).toContain('legacyDrawingHF'); // the setup took hold

      expect(await deleteXlsxComment({ ...on(target, 'hf.xlsx'), id: added.id })).toEqual({ ok: true });
      expect(await partOf(target, relsPart)).toContain('rIdHF');
      expect(await partOf(target, 'xl/worksheets/sheet1.xml')).toContain('legacyDrawingHF');
    });
  });

  it('every change refuses an id with no matching thread or reply as "comment-not-found", leaving the file byte-identical', async () => {
    await withXlsx(DOCLING, async (target) => {
      const before = await readFile(target);
      const f7 = await threadAt(target, 'F7');
      const missing = `${f7.id}-r9`;
      const ops: Array<Promise<unknown>> = [
        replyToXlsxComment({ ...on(target), id: NO_SUCH_ID, text: 'nope', author: 'user' }),
        editXlsxComment({ ...on(target), id: NO_SUCH_ID, text: 'x' }),
        deleteXlsxComment({ ...on(target), id: NO_SUCH_ID }),
        editXlsxReply({ ...on(target), id: f7.id, replyId: missing, text: 'x' }),
        deleteXlsxReply({ ...on(target), id: f7.id, replyId: missing }),
      ];
      for (const r of await Promise.all(ops)) expect(r).toEqual({ ok: false, error: 'comment-not-found' });
      expect(await readFile(target)).toEqual(before);
    });
  });

  it('says so instead of guessing when two threads share an id or a sheet\'s comment wiring is broken', async () => {
    await withXlsx(DOCLING, async (target) => {
      // Hand-crafted: give G12's root F7's GUID (neither real fixture has this).
      await rewritePart(target, 'xl/threadedComments/threadedComment1.xml', (x) =>
        x.replace('id="{3A26E9AE-8B38-864D-BAF4-BA5D9C6E1DA4}"', 'id="{04C1C54B-2744-A647-93D1-A99C27C7EFDC}"'));
      // A hint at a nonexistent cell forces the full-workbook scan, which now finds both.
      expect(await resolveXlsxComment({ ...on(target), id: 'xt-1-Q1-04C1C54B-2744-A647-93D1-A99C27C7EFDC' })).toEqual({ ok: false, error: 'ambiguous-comment-id' });
    });
    // WHY: the scan used to skip a badly wired sheet, so a trapped thread read as "gone" instead of "found but unsafe".
    await withXlsx(ELDEN, async (target) => {
      await rewritePart(target, 'xl/worksheets/sheet1.xml', (x) => {
        const bad = x.replace(/<legacyDrawing r:id="[^"]+"\/>/, '<legacyDrawing r:id="rId999"/>');
        expect(bad).not.toBe(x);
        return bad;
      });
      expect(await resolveXlsxComment({ ...on(target, 'elden.xlsx'), id: 'xt-2-Z1-00000000-0000-0000-0000-000000000000' })).toEqual({ ok: false, error: 'ambiguous-comment-wiring' });
    });
  });
});
