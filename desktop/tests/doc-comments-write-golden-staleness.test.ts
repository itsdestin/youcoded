// T21's own staleness self-check (docs/active/specs/2026-09-26-doc-comments-
// build-design.md §9.3, §8 T21): "desktop's own CI adds a self-check that
// fails loudly if freshly-generated output no longer matches the committed
// golden fixture, so staleness is caught immediately rather than only the
// next time someone remembers to regenerate it."
//
// WHY this matters: the cross-platform parity tests (`DocxComments
// CrossPlatformParityTest.kt`, `XlsxCommentsCrossPlatformParityTest.kt`) read
// the COMMITTED golden `.docx`/`.xlsx` bytes directly — they never re-run
// desktop's writer. If a future change to `docx-comments.ts`/`xlsx-
// comments.ts` alters the write path's output shape (e.g. a different but
// individually-valid relationship-id scheme) WITHOUT the committed golden
// fixture being regenerated, desktop's own CI (which only checks its writer's
// FRESH output against fresh expectations) could stay green while the
// Kotlin-side test silently keeps comparing against now-STALE bytes that no
// longer represent what desktop's current code actually produces. This test
// closes that gap: it re-runs the EXACT recorded operation from each
// committed `write-golden/*.json` "recipe" against a fresh copy of the SAME
// original fixture, then asserts the fresh result still matches the
// committed golden — on drift, THIS test goes red immediately, on the
// desktop side, in the same CI run that introduced the change.
//
// WHY structural equality (via each format's own real reader), not a raw
// byte diff: `w:date`/`w16cex:dateUtc` (docx) and each `dT` a fresh `add`/
// `reply` stamps (xlsx) are real wall-clock timestamps — two runs of the
// SAME generator at two different real moments can never be byte-identical.
// The comparison this test makes is the SAME one already established and
// reviewed for cross-RUNTIME parity (`assertSameIgnoringTimestamps` in the
// Kotlin parity tests): every OBSERABLE field a caller can read back must
// match, `createdAt` excluded. A brand-new xlsx thread's own GUID is ALSO
// excluded for the same reason `XlsxCommentsCrossPlatformParityTest.kt`
// excludes it: `mutateAddXlsxComment` mints a fresh random GUID per call, so
// even two same-process runs of the SAME writer disagree on it by design.
import { describe, it, expect } from 'vitest';
import { readFile, writeFile, mkdtemp } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import JSZip from 'jszip';
import {
  readDocxComments,
  addDocxComment,
  replyToDocxComment,
  resolveDocxComment,
  reopenDocxComment,
  moveDocxComment,
  editDocxComment,
  editDocxReply,
  deleteDocxComment,
  deleteDocxReply,
} from '../src/main/doc-comments/docx-comments';
import {
  readXlsxComments,
  addXlsxComment,
  replyToXlsxComment,
  resolveXlsxComment,
  reopenXlsxComment,
  moveXlsxComment,
  editXlsxComment,
  editXlsxReply,
  deleteXlsxComment,
  deleteXlsxReply,
} from '../src/main/doc-comments/xlsx-comments';
import type { CommentSelector, PersistedComment } from '../src/shared/doc-comments-types';

const FIXTURES_DIR = join(__dirname, 'fixtures', 'doc-comments');
const GOLDEN_DIR = join(FIXTURES_DIR, 'write-golden');
const THREADED_REF_DIR = join(__dirname, '..', '..', 'shared-fixtures', 'doc-comments', 'xlsx-threaded-reference');

function textSelector(exact: string): CommentSelector {
  return { kind: 'text', selector: { type: 'TextQuoteSelector', exact, prefix: '', suffix: '', occurrence: 0 } };
}
function cellSelector(cell: string, sheet?: string): CommentSelector {
  return { kind: 'cell', selector: { type: 'CellSelector', cell, ...(sheet ? { sheet } : {}) } };
}

async function scratchCopyOf(bytes: Buffer | Uint8Array, name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ycd-golden-staleness-'));
  const target = join(dir, name);
  await writeFile(target, bytes);
  return target;
}

/** Field-for-field equality excluding `createdAt` (always) and `id`
 *  (`excludeId: true` — a brand-new xlsx thread's own freshly-minted GUID). */
function assertSameContent(expected: PersistedComment, actual: PersistedComment, label: string, excludeId = false) {
  if (!excludeId) expect(actual.id, `${label}: id`).toBe(expected.id);
  expect(actual.selector, `${label}: selector`).toEqual(expected.selector);
  expect(actual.text, `${label}: text`).toBe(expected.text);
  expect(actual.author, `${label}: author`).toBe(expected.author);
  expect(actual.resolved, `${label}: resolved`).toBe(expected.resolved);
  expect(actual.replies.map((r) => [r.author, r.text]), `${label}: replies`).toEqual(expected.replies.map((r) => [r.author, r.text]));
  expect(actual.history.map((h) => [h.by, h.action]), `${label}: history`).toEqual(expected.history.map((h) => [h.by, h.action]));
}

describe('doc-comments write-golden staleness self-check — docx', () => {
  const CASES = [
    { name: 'add-launch-brief', op: 'add', args: (a: any) => ({ selector: textSelector(a.exact), text: a.text, author: a.author }) },
    { name: 'add-spanning-comment', op: 'add', args: (a: any) => ({ selector: textSelector(a.exact), text: a.text, author: a.author }) },
    { name: 'add-word365-realistic', op: 'add', args: (a: any) => ({ selector: textSelector(a.exact), text: a.text, author: a.author }) },
    { name: 'reply-launch-brief', op: 'reply', args: (a: any) => ({ id: a.id, text: a.text, author: a.author }) },
    { name: 'resolve-spanning-comment', op: 'resolve', args: (a: any) => ({ id: a.id }) },
    { name: 'reopen-launch-brief', op: 'reopen', args: (a: any) => ({ id: a.id }) },
    { name: 'move-launch-brief', op: 'move', args: (a: any) => ({ id: a.id, newSelector: textSelector(a.newExact) }) },
    { name: 'move-word365-realistic', op: 'move', args: (a: any) => ({ id: a.id, newSelector: textSelector(a.newExact) }) },
    // Edit/delete build (2026-09-28, design doc §"Edit and delete") — this
    // task's own T21 parity extension, previously "not extended in this pass".
    { name: 'edit-launch-brief', op: 'edit', args: (a: any) => ({ id: a.id, text: a.text }) },
    { name: 'edit-reply-launch-brief', op: 'edit-reply', args: (a: any) => ({ id: a.id, replyId: a.replyId, text: a.text }) },
    { name: 'delete-reply-launch-brief', op: 'delete-reply', args: (a: any) => ({ id: a.id, replyId: a.replyId }) },
    { name: 'delete-thread-launch-brief', op: 'delete', args: (a: any) => ({ id: a.id }) },
  ] as const;

  for (const testCase of CASES) {
    it(`${testCase.name}: desktop's CURRENT writer still reproduces the committed golden`, async () => {
      const recipe = JSON.parse(await readFile(join(GOLDEN_DIR, `${testCase.name}.json`), 'utf8'));
      const originalBytes = await readFile(join(FIXTURES_DIR, recipe.fixture));
      const target = await scratchCopyOf(originalBytes, recipe.fixture);
      const callArgs = testCase.args(recipe.args);

      let result;
      if (testCase.op === 'add') result = await addDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'reply') result = await replyToDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'resolve') result = await resolveDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'reopen') result = await reopenDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'move') result = await moveDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'edit') result = await editDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'edit-reply') result = await editDocxReply({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else if (testCase.op === 'delete') result = await deleteDocxComment({ absolutePath: target, path: recipe.path, ...(callArgs as any) });
      else result = await deleteDocxReply({ absolutePath: target, path: recipe.path, ...(callArgs as any) });

      expect(result.ok, `fresh write failed: ${JSON.stringify(result)}`).toBe(true);

      const goldenBytes = await readFile(join(GOLDEN_DIR, `${testCase.name}.docx`));
      const freshBytes = await readFile(target);
      const goldenRead = await readDocxComments(goldenBytes, recipe.path);
      const freshRead = await readDocxComments(freshBytes, recipe.path);
      expect(goldenRead.ok, 'committed golden must still parse').toBe(true);
      expect(freshRead.ok, 'freshly-written output must still parse').toBe(true);
      if (!goldenRead.ok || !freshRead.ok) return;

      const goldenComments = [...goldenRead.comments].sort((a, b) => a.id.localeCompare(b.id));
      const freshComments = [...freshRead.comments].sort((a, b) => a.id.localeCompare(b.id));
      expect(freshComments.length, `${testCase.name}: comment count drifted from the committed golden`).toBe(goldenComments.length);
      for (let i = 0; i < goldenComments.length; i++) {
        assertSameContent(goldenComments[i], freshComments[i], `${testCase.name} comments[${i}]`);
      }
    });
  }
});

describe('doc-comments write-golden staleness self-check — xlsx', () => {
  // WHY shared: every xlsx case re-reads the committed golden and the fresh output the same way.
  async function readGoldenAndFresh(goldenName: string, recipePath: string, target: string) {
    const goldenRead = await readXlsxComments(await readFile(join(GOLDEN_DIR, `${goldenName}.xlsx`)), recipePath);
    const freshRead = await readXlsxComments(await readFile(target), recipePath);
    expect(goldenRead.ok).toBe(true);
    expect(freshRead.ok).toBe(true);
    if (!goldenRead.ok || !freshRead.ok) throw new Error('golden or fresh xlsx did not parse');
    return { golden: goldenRead.comments, fresh: freshRead.comments };
  }
  async function loadRecipe(name: string, fixturesDir = THREADED_REF_DIR) {
    const recipe = JSON.parse(await readFile(join(GOLDEN_DIR, `${name}.json`), 'utf8'));
    const target = await scratchCopyOf(await readFile(join(fixturesDir, recipe.fixture)), recipe.fixture);
    return { recipe, target };
  }
  const byId = (list: PersistedComment[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  function assertAllSame(golden: PersistedComment[], fresh: PersistedComment[], label: string, countMsg: string) {
    const g = byId(golden);
    const f = byId(fresh);
    expect(f.length, countMsg).toBe(g.length);
    for (let i = 0; i < g.length; i++) assertSameContent(g[i], f[i], `${label} comments[${i}]`);
  }
  function assertRestSame(golden: PersistedComment[], fresh: PersistedComment[], goldenId: string, freshId: string, label: string, countMsg?: string) {
    const g = byId(golden.filter((c) => c.id !== goldenId));
    const f = byId(fresh.filter((c) => c.id !== freshId));
    expect(f.length, countMsg).toBe(g.length);
    for (let i = 0; i < g.length; i++) assertSameContent(g[i], f[i], `${label} unrelated[${i}]`);
  }

  it("add-docling: desktop's CURRENT writer still reproduces the committed golden", async () => {
    const { recipe, target } = await loadRecipe('add-docling');
    const step = recipe.steps[0];
    const result = await addXlsxComment({ absolutePath: target, path: recipe.path, selector: cellSelector(step.args.cell), text: step.args.text, author: step.args.author });
    expect(result.ok, `fresh write failed: ${JSON.stringify(result)}`).toBe(true);

    const { golden, fresh } = await readGoldenAndFresh('add-docling', recipe.path, target);
    const isNew = (c: PersistedComment) => c.selector.kind === 'cell' && c.selector.selector.cell === step.args.cell;
    const goldenNew = golden.find(isNew)!;
    const freshNew = fresh.find(isNew)!;
    expect(goldenNew, 'committed golden missing the new thread').toBeDefined();
    expect(freshNew, 'fresh output missing the new thread').toBeDefined();
    assertSameContent(goldenNew, freshNew, 'add-docling new thread', true);
    // Every OTHER thread in this real (small, 2-thread) fixture is untouched.
    assertRestSame(golden, fresh, goldenNew.id, freshNew.id, 'add-docling');
  });

  it("move-docling: desktop's CURRENT writer still reproduces the committed golden", async () => {
    const { recipe, target } = await loadRecipe('move-docling');
    const step = recipe.steps[0];
    const result = await moveXlsxComment({ absolutePath: target, path: recipe.path, id: step.args.id, newSelector: cellSelector(step.args.newCell) });
    expect(result.ok, `fresh write failed: ${JSON.stringify(result)}`).toBe(true);

    const { golden, fresh } = await readGoldenAndFresh('move-docling', recipe.path, target);
    const isMoved = (c: PersistedComment) => c.selector.kind === 'cell' && c.selector.selector.cell === step.args.newCell;
    const goldenMoved = golden.find(isMoved)!;
    const freshMoved = fresh.find(isMoved)!;
    // A move never mints a fresh GUID (§4.2/§4.3), so the id IS deterministic
    // here — compared for real equality, unlike a brand-new `add`ed thread.
    assertSameContent(goldenMoved, freshMoved, 'move-docling moved thread', false);
    assertRestSame(golden, fresh, goldenMoved.id, freshMoved.id, 'move-docling');
  });

  // Single-step recipes whose whole comment list must match the golden.
  // resolve-b19-sibling runs over ~700 threads; the edit/delete ones reuse docling's F7 (root + reply) and G12 (root only).
  const SINGLE_STEP_CASES = [
    { name: 'resolve-b19-sibling', run: (t: string, p: string, a: any) => resolveXlsxComment({ absolutePath: t, path: p, id: a.id }), countMsg: 'comment count drifted from the committed golden (all ~700 threads, including B19 siblings)' },
    { name: 'edit-docling', run: (t: string, p: string, a: any) => editXlsxComment({ absolutePath: t, path: p, id: a.id, text: a.text }) },
    { name: 'edit-reply-docling', run: (t: string, p: string, a: any) => editXlsxReply({ absolutePath: t, path: p, id: a.id, replyId: a.replyId, text: a.text }) },
    { name: 'delete-reply-docling', run: (t: string, p: string, a: any) => deleteXlsxReply({ absolutePath: t, path: p, id: a.id, replyId: a.replyId }) },
    { name: 'delete-thread-docling', run: (t: string, p: string, a: any) => deleteXlsxComment({ absolutePath: t, path: p, id: a.id }), keepsG12: true },
  ] as const;

  it.each(SINGLE_STEP_CASES)("$name: desktop's CURRENT writer still reproduces the committed golden", async (testCase) => {
    const { recipe, target } = await loadRecipe(testCase.name);
    const result = await testCase.run(target, recipe.path, recipe.steps[0].args);
    expect(result.ok, `fresh write failed: ${JSON.stringify(result)}`).toBe(true);

    const { golden, fresh } = await readGoldenAndFresh(testCase.name, recipe.path, target);
    assertAllSame(golden, fresh, testCase.name, ('countMsg' in testCase && testCase.countMsg) || `${testCase.name}: comment count drifted from the committed golden`);
    // G12's independent thread must survive both the golden and the fresh write.
    if ('keepsG12' in testCase) expect(fresh.some((c) => c.selector.kind === 'cell' && c.selector.selector.cell === 'G12')).toBe(true);
  });

  it("elden-sequence: desktop's CURRENT writer still reproduces the committed golden", async () => {
    const { recipe, target } = await loadRecipe('elden-sequence');
    const base = { absolutePath: target, path: recipe.path };

    let currentId: string | undefined;
    for (const step of recipe.steps as any[]) {
      let r;
      if (step.op === 'add') {
        r = await addXlsxComment({ ...base, selector: cellSelector(step.args.cell, step.args.sheet), text: step.args.text, author: step.args.author });
        if (r.ok) currentId = r.id;
      } else if (step.op === 'reply') {
        r = await replyToXlsxComment({ ...base, id: currentId!, text: step.args.text, author: step.args.author });
      } else if (step.op === 'resolve') {
        r = await resolveXlsxComment({ ...base, id: currentId! });
      } else if (step.op === 'reopen') {
        r = await reopenXlsxComment({ ...base, id: currentId! });
      } else if (step.op === 'move') {
        r = await moveXlsxComment({ ...base, id: currentId!, newSelector: cellSelector(step.args.newCell, step.args.newSheet) });
        if (r.ok) currentId = r.id;
      }
      expect(r!.ok, `${step.op} step failed: ${JSON.stringify(r)}`).toBe(true);
    }

    const lastStep = recipe.steps[recipe.steps.length - 1];
    expect(lastStep.op, "this test's own final-state assertions assume the sequence ends with move").toBe('move');

    const { golden, fresh } = await readGoldenAndFresh('elden-sequence', recipe.path, target);
    const isFinal = (c: PersistedComment) =>
      c.selector.kind === 'cell' && c.selector.selector.cell === lastStep.args.newCell && c.selector.selector.sheet === lastStep.args.newSheet;
    const goldenFinal = golden.find(isFinal)!;
    const freshFinal = fresh.find(isFinal)!;
    expect(goldenFinal, 'committed golden missing the final moved thread').toBeDefined();
    expect(freshFinal, 'fresh output missing the final moved thread').toBeDefined();
    assertSameContent(goldenFinal, freshFinal, 'elden-sequence final thread', true);
    expect(freshFinal.resolved, 'resolve followed by reopen (then a move) must leave the thread unresolved').toBe(false);
    assertRestSame(golden, fresh, goldenFinal.id, freshFinal.id, 'elden-sequence', 'unrelated thread count drifted (including the other 4 B19 siblings)');
  });

  it("delete-last-comment-fresh: desktop's CURRENT writer still reproduces the committed golden, including part cleanup", async () => {
    const recipe = JSON.parse(await readFile(join(GOLDEN_DIR, 'delete-last-comment-fresh.json'), 'utf8'));
    const [addStep, deleteStep] = recipe.steps;
    const originalBytes = await readFile(join(FIXTURES_DIR, recipe.fixture));
    const target = await scratchCopyOf(originalBytes, recipe.fixture);

    const addResult = await addXlsxComment({ absolutePath: target, path: recipe.path, selector: cellSelector(addStep.args.cell), text: addStep.args.text, author: addStep.args.author });
    expect(addResult.ok, `fresh add failed: ${JSON.stringify(addResult)}`).toBe(true);
    if (!addResult.ok) return;
    const deleteResult = await deleteXlsxComment({ absolutePath: target, path: recipe.path, id: addResult.id });
    expect(deleteResult.ok, `fresh delete failed: ${JSON.stringify(deleteResult)}`).toBe(true);

    const freshRead = await readXlsxComments(await readFile(target), recipe.path);
    expect(freshRead).toEqual({ ok: true, comments: [] });

    // The committed golden itself must still read back as zero comments too.
    const goldenRead = await readXlsxComments(await readFile(join(GOLDEN_DIR, 'delete-last-comment-fresh.xlsx')), recipe.path);
    expect(goldenRead).toEqual({ ok: true, comments: [] });

    // Structural cleanup — every comment part, its rels, content-type
    // overrides and the worksheet's own <legacyDrawing> are all gone, on
    // BOTH the committed golden and the freshly-written output (mirrors
    // spreadsheet-comments.test.ts's own from-scratch last-comment-cleanup pin).
    for (const [label, bytes] of [
      ['golden', await readFile(join(GOLDEN_DIR, 'delete-last-comment-fresh.xlsx'))],
      ['fresh', await readFile(target)],
    ] as const) {
      const zip = await JSZip.loadAsync(bytes);
      expect(zip.file('xl/comments1.xml'), `${label}: comments1.xml must be gone`).toBeNull();
      expect(zip.file('xl/drawings/vmlDrawing1.vml'), `${label}: vmlDrawing1.vml must be gone`).toBeNull();
      expect(zip.file('xl/threadedComments/threadedComment1.xml'), `${label}: threadedComment1.xml must be gone`).toBeNull();
      const worksheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      expect(worksheetXml, `${label}: legacyDrawing must be gone`).not.toContain('legacyDrawing');
      const relsFile = zip.file('xl/worksheets/_rels/sheet1.xml.rels');
      if (relsFile) {
        const relsXml = await relsFile.async('string');
        expect(relsXml, `${label}: rels must not reference the removed comment parts`).not.toMatch(/comments1\.xml|vmlDrawing1\.vml|threadedComment1\.xml/);
      }
    }
  });
});
