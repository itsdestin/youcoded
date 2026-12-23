// The reverse-direction golden (design §9.3): Kotlin wrote these fixtures once and desktop's real readers must
// read them (every other parity golden is desktop-writes, Android-reads). The recipe is in
// shared-fixtures/doc-comments/kotlin-write-golden/*.json. To regenerate, write a throwaway JUnit generator
// that applies the same ops to launch-brief.docx / docling-xlsx-comments.xlsx.
import { describe, it, expect } from 'vitest';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { readDocxComments } from '../src/main/doc-comments/docx-comments';
import { readXlsxComments } from '../src/main/doc-comments/xlsx-comments';

const KOTLIN_GOLDEN_DIR = join(__dirname, '..', '..', 'shared-fixtures', 'doc-comments', 'kotlin-write-golden');

describe('doc-comments — desktop reads a Kotlin-WRITTEN docx (the reverse direction)', () => {
  it('the add -> reply -> resolve -> move sequence Kotlin wrote reads back correctly through the real desktop reader', async () => {
    const recipe = JSON.parse(await readFile(join(KOTLIN_GOLDEN_DIR, 'docx-add-reply-resolve-move.json'), 'utf8'));
    const bytes = await readFile(join(KOTLIN_GOLDEN_DIR, 'docx-add-reply-resolve-move.docx'));
    const result = await readDocxComments(bytes, recipe.path);
    expect(result.ok, `desktop's reader must parse what Kotlin wrote: ${JSON.stringify(result)}`).toBe(true);
    if (!result.ok) return;

    // The comment MOVED off its original `addExact` location — search for it
    // by content instead of position, matching the original fixture's own
    // OTHER (untouched) comment count as a sanity floor.
    const moved = result.comments.find((c) => c.text === recipe.addText);
    expect(moved, 'the comment Kotlin added, replied to, resolved, then moved must still be found').toBeDefined();
    if (!moved) return;
    expect(moved.author).toBe('person:You'); // Word/Excel comments always attribute to a person; 'user' -> displayName 'You' (§4.2/DocCommentTypes)
    expect(moved.resolved).toBe(true);
    expect(moved.replies).toHaveLength(1);
    expect(moved.replies[0].text).toBe(recipe.replyText);
    expect(moved.replies[0].author).toBe('person:Assistant'); // 'assistant' -> displayName 'Assistant'
    expect(moved.selector.kind).toBe('text');
    if (moved.selector.kind === 'text') {
      expect(moved.selector.selector.exact).toBe(recipe.newExact);
    }

    // The comment must no longer be anchored at its ORIGINAL location.
    const stillAtOriginal = result.comments.some(
      (c) => c.selector.kind === 'text' && c.selector.selector.exact === recipe.addExact && c.text === recipe.addText
    );
    expect(stillAtOriginal, 'the OLD location must have no comment left after the move').toBe(false);

    // launch-brief.docx's own pre-existing comments (unrelated to this
    // sequence) are untouched — the desktop reader still finds them.
    const original = await readDocxComments(await readFile(join(__dirname, 'fixtures', 'doc-comments', 'launch-brief.docx')), recipe.path);
    expect(original.ok).toBe(true);
    if (original.ok) {
      expect(result.comments.length).toBe(original.comments.length + 1);
    }
  });

  // Kotlin edited w-0's text and deleted w-1's WHOLE thread in a fresh copy of launch-brief.docx.
  it('the edit -> delete sequence Kotlin wrote reads back correctly through the real desktop reader', async () => {
    const recipe = JSON.parse(await readFile(join(KOTLIN_GOLDEN_DIR, 'docx-edit-delete.json'), 'utf8'));
    const bytes = await readFile(join(KOTLIN_GOLDEN_DIR, 'docx-edit-delete.docx'));
    const result = await readDocxComments(bytes, recipe.path);
    expect(result.ok, `desktop's reader must parse what Kotlin wrote: ${JSON.stringify(result)}`).toBe(true);
    if (!result.ok) return;

    const edited = result.comments.find((c) => c.id === recipe.editId);
    expect(edited, 'the comment Kotlin edited must still be found').toBeDefined();
    expect(edited?.text).toBe(recipe.editText);

    const deleted = result.comments.find((c) => c.id === recipe.deletedId);
    expect(deleted, 'the thread Kotlin deleted must be completely gone').toBeUndefined();
    // The deleted thread's own reply must be gone too — proof a Kotlin
    // delete removes every reply chained to the root, not just the root's
    // own document.xml anchor.
    const danglingReply = result.comments.some((c) => c.replies.some((r) => r.id === recipe.deletedReplyId));
    expect(danglingReply, "the deleted thread's reply must not survive anywhere").toBe(false);

    // launch-brief.docx's own pre-existing comment count minus the one whole
    // thread Kotlin deleted.
    const original = await readDocxComments(await readFile(join(__dirname, 'fixtures', 'doc-comments', 'launch-brief.docx')), recipe.path);
    expect(original.ok).toBe(true);
    if (original.ok) {
      expect(result.comments.length).toBe(original.comments.length - 1);
    }
  });
});

describe('doc-comments — desktop reads a Kotlin-WRITTEN xlsx (the reverse direction)', () => {
  it('the add -> reply -> resolve -> move sequence Kotlin wrote reads back correctly through the real desktop reader', async () => {
    const recipe = JSON.parse(await readFile(join(KOTLIN_GOLDEN_DIR, 'xlsx-add-reply-resolve-move.json'), 'utf8'));
    const bytes = await readFile(join(KOTLIN_GOLDEN_DIR, 'xlsx-add-reply-resolve-move.xlsx'));
    const result = await readXlsxComments(bytes, recipe.path);
    expect(result.ok, `desktop's reader must parse what Kotlin wrote: ${JSON.stringify(result)}`).toBe(true);
    if (!result.ok) return;

    const moved = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === recipe.newCell);
    expect(moved, 'the comment Kotlin added, replied to, resolved, then moved must be at its new cell').toBeDefined();
    if (!moved) return;
    expect(moved.text).toBe(recipe.addText);
    expect(moved.author).toBe('person:You'); // Word/Excel comments always attribute to a person; 'user' -> displayName 'You' (§4.2/DocCommentTypes)
    expect(moved.resolved).toBe(true);
    expect(moved.replies).toHaveLength(1);
    expect(moved.replies[0].text).toBe(recipe.replyText);
    expect(moved.replies[0].author).toBe('person:Assistant'); // 'assistant' -> displayName 'Assistant'

    const stillAtOriginal = result.comments.some((c) => c.selector.kind === 'cell' && c.selector.selector.cell === recipe.addCell);
    expect(stillAtOriginal, 'the OLD cell must have no thread left after the move').toBe(false);

    // docling's own real pre-existing F7/G12 threads are untouched.
    const original = await readXlsxComments(
      await readFile(join(__dirname, '..', '..', 'shared-fixtures', 'doc-comments', 'xlsx-threaded-reference', 'docling-xlsx-comments.xlsx')),
      recipe.path
    );
    expect(original.ok).toBe(true);
    if (original.ok) {
      expect(result.comments.length).toBe(original.comments.length + 1);
    }
  });

  // Kotlin edited G12's text and deleted F7's WHOLE thread in a fresh copy of the docling fixture.
  it('the edit -> delete sequence Kotlin wrote reads back correctly through the real desktop reader', async () => {
    const recipe = JSON.parse(await readFile(join(KOTLIN_GOLDEN_DIR, 'xlsx-edit-delete.json'), 'utf8'));
    const bytes = await readFile(join(KOTLIN_GOLDEN_DIR, 'xlsx-edit-delete.xlsx'));
    const result = await readXlsxComments(bytes, recipe.path);
    expect(result.ok, `desktop's reader must parse what Kotlin wrote: ${JSON.stringify(result)}`).toBe(true);
    if (!result.ok) return;

    const edited = result.comments.find((c) => c.selector.kind === 'cell' && c.selector.selector.cell === recipe.editCell);
    expect(edited, 'the thread Kotlin edited must still be found').toBeDefined();
    expect(edited?.text).toBe(recipe.editText);

    const deleted = result.comments.some((c) => c.selector.kind === 'cell' && c.selector.selector.cell === recipe.deletedCell);
    expect(deleted, 'the thread Kotlin deleted must be completely gone').toBe(false);

    // docling's own pre-existing thread count minus the one whole thread
    // Kotlin deleted.
    const original = await readXlsxComments(
      await readFile(join(__dirname, '..', '..', 'shared-fixtures', 'doc-comments', 'xlsx-threaded-reference', 'docling-xlsx-comments.xlsx')),
      recipe.path
    );
    expect(original.ok).toBe(true);
    if (original.ok) {
      expect(result.comments.length).toBe(original.comments.length - 1);
    }
  });
});
