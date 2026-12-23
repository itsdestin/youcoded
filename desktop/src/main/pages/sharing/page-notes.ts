// The Allow for notes that came with someone else's page (page.md): what the screens show, and the answer.
// Whether the assistant gets them is decided in one place, share-record.ts notesMayReachAssistant; this only
// reads and writes the two fields it looks at.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PageNotes } from '../../../shared/page-share-types';
import { notesFingerprint, readRecord, writeRecord } from './share-record';

/** The most that is sent to the Read popup; a page package is far smaller. */
const SHOWN_MAX = 200_000;
const NONE: PageNotes = { state: 'none', changed: false, text: '', hash: '' };

export async function readPageNotes(pageDir: string): Promise<PageNotes> {
  const raw = await fs.readFile(path.join(pageDir, 'page.md')).catch(() => null); // benign: no notes file, nothing to ask about
  if (!raw || !raw.toString('utf8').trim()) return NONE;
  const record = await readRecord(pageDir);
  // A page made here, or a record that cannot be read: nothing an answer could be written into.
  if (!record || record.notes === undefined) return NONE;
  const hash = notesFingerprint(raw);
  const answered = record.notesHash === hash && (record.notes === 'allowed' || record.notes === 'declined');
  return {
    state: answered ? (record.notes as 'allowed' | 'declined') : 'waiting',
    changed: !answered && !!record.notesHash && record.notesHash !== hash,
    text: raw.toString('utf8').slice(0, SHOWN_MAX),
    hash,
  };
}

/** False when the notes are not the ones the person read (or there is nothing to answer): nothing is written. */
export async function answerPageNotes(pageDir: string, allow: boolean, hash: string): Promise<boolean> {
  const now = await readPageNotes(pageDir);
  if (now.state === 'none' || now.hash !== hash) return false;
  const record = await readRecord(pageDir);
  if (!record || record.pending) return false; // an update is half way: ask again once it has finished
  await writeRecord(pageDir, { ...record, notes: allow ? 'allowed' : 'declined', notesHash: hash });
  return true;
}
