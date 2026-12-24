// Allow / Don't use for the notes that came with someone else's page: an answer belongs to the exact notes read.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { answerPageNotes, readPageNotes } from '../src/main/pages/sharing/page-notes';
import { notesMayReachAssistant, readRecord, writeRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';

let dir: string;
const notes = (text: string) => writeFileSync(path.join(dir, 'page.md'), text);
const record = (over: Partial<ShareRecord> = {}) => writeRecord(dir, { v: 1, packageId: 'p', origin: 'link', source: null, contentId: 'sha256:x', notes: 'withheld', ...over });
const reaches = async () => notesMayReachAssistant(dir, Buffer.from((await readPageNotes(dir)).text));

beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'page-notes-')); mkdirSync(path.join(dir, '.share')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('notes that came with a page', () => {
  it('wait for an answer, and reach the assistant only after Allow', async () => {
    notes('Keep amounts in dollars.'); await record();
    const before = await readPageNotes(dir);
    expect(before).toMatchObject({ state: 'waiting', changed: false, text: 'Keep amounts in dollars.' });
    expect(await answerPageNotes(dir, true, before.hash)).toBe(true);
    expect((await readPageNotes(dir)).state).toBe('allowed');
    expect(await reaches()).toBe(true);
    expect((await readRecord(dir))?.origin).toBe('link'); // the rest of the record is kept
  });

  it('can be turned down, and turned on again later', async () => {
    notes('n'); await record();
    const { hash } = await readPageNotes(dir);
    await answerPageNotes(dir, false, hash);
    expect((await readPageNotes(dir)).state).toBe('declined');
    expect(await reaches()).toBe(false);
    await answerPageNotes(dir, true, hash);
    expect(await reaches()).toBe(true);
  });

  it('refuse an answer about notes that are no longer the ones in the folder, and ask again as changed', async () => {
    notes('old'); await record();
    const { hash } = await readPageNotes(dir);
    await answerPageNotes(dir, true, hash);
    notes('new');
    expect(await readPageNotes(dir)).toMatchObject({ state: 'waiting', changed: true, text: 'new' });
    expect(await answerPageNotes(dir, true, hash)).toBe(false);
    expect(await reaches()).toBe(false);
  });

  it('ask nothing for a page made here, a page with no notes, or a record that cannot be read', async () => {
    notes('mine');
    rmSync(path.join(dir, '.share'), { recursive: true });
    expect((await readPageNotes(dir)).state).toBe('none');
    mkdirSync(path.join(dir, '.share'));
    writeFileSync(path.join(dir, '.share', 'record.json'), '{half');
    expect((await readPageNotes(dir)).state).toBe('none');
    expect(await answerPageNotes(dir, true, (await readPageNotes(dir)).hash)).toBe(false);
    await record(); rmSync(path.join(dir, 'page.md'));
    expect((await readPageNotes(dir)).state).toBe('none');
  });
});
