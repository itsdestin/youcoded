import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/artifacts/project-watcher', () => ({ noteOwnWrite: vi.fn() }));
vi.mock('../../src/main/logger', () => ({ log: vi.fn() }));

import { createOfficeCommands, drainSession } from '../../src/main/office/office-commands';
import { keepPhoneRecordsIn } from '../../src/main/office/office-phone-record';
import { keepRecoveryIn, offerRecovery, resetRecoveryForTests } from '../../src/main/office/office-recovery';
import { createSessions } from '../../src/main/office/office-sessions';
import { FORMAT } from '../../src/main/office/x2t';

const b64 = (s: string) => Buffer.from(s).toString('base64');
let dir: string; let file: string; let journals: string;
let sessions: ReturnType<typeof createSessions>;
let run: ReturnType<typeof createOfficeCommands>;

/** Opening unpacks one picture beside the working copy; saving writes the working copy and the pictures it can see. */
const convert = async (_root: string, from: string, to: string, format: number) => {
  if (format === FORMAT.bin) {
    await mkdir(path.join(path.dirname(to), 'media'), { recursive: true });
    await writeFile(path.join(path.dirname(to), 'media', 'image1.png'), 'as opened');
    await writeFile(to, await readFile(from));
    return;
  }
  const media = path.join(path.dirname(from), 'media');
  const seen = await Promise.all((await readdir(media).catch(() => [] as string[])).sort().map(async (n) => `${n}=${await readFile(path.join(media, n), 'utf8')}`));
  await writeFile(to, `PK\x03\x04${await readFile(from, 'utf8')} [${seen.join(', ')}]`);
};
const text = async (f: string) => (await readFile(path.join(dir, 'docs', f), 'utf8')).replace('PK\x03\x04', '');
/** A phone with a picture inserted and typing the file does not hold, whose session then ends. */
async function phoneEndsWithTyping() {
  const s = await sessions.open(file, -1);
  await run(s.token, 'open_file', {});
  await run(s.token, 'recovery_begin', { docType: 'word' });
  await writeFile(path.join(s.temp, 'media', 'picture-0123456789abcdef.png'), 'inserted');
  await run(s.token, 'save_changes', { changes: ['a'], deleteIndex: null });
  await sessions.close(s.token);
  return s.token;
}
async function phoneReturns(from: string) {
  const s = await sessions.open(file, -2);
  await run(s.token, 'open_file', { resume: from });
  await run(s.token, 'write_editor_bin', { data: b64('phone words') });
  return { s, saved: await run(s.token, 'save_file', {}) };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'office-phone-return-'));
  journals = path.join(dir, 'data', 'office-recovery');
  file = path.join(dir, 'docs', 'Plan.docx');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'first');
  keepRecoveryIn(path.join(dir, 'data'));
  await keepPhoneRecordsIn(path.join(dir, 'data'));
  sessions = createSessions(path.join(dir, 'base'), { drain: drainSession });
  run = createOfficeCommands({ root: dir, sessions, convert: convert as never });
});
afterEach(async () => { resetRecoveryForTests(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

describe('a phone whose session ended while its editor was open', () => {
  it('saves into the file with the pictures its editor names, and nothing old is offered again', async () => {
    const { saved } = await phoneReturns(await phoneEndsWithTyping());
    expect(saved).toBe('ok');
    expect(await text('Plan.docx')).toBe('phone words [image1.png=as opened, picture-0123456789abcdef.png=inserted]');
    expect(await readdir(journals)).toEqual([]);
  });

  it('never writes over a file that changed meanwhile: its version goes beside it, and later saves follow', async () => {
    const from = await phoneEndsWithTyping();
    await writeFile(file, 'newer work');
    await writeFile(path.join(dir, 'docs', 'Plan (copy from phone).docx'), 'an earlier copy');
    const { s, saved } = await phoneReturns(from);
    expect(saved).toBe('copy:Plan (copy from phone 2).docx');
    await run(s.token, 'write_editor_bin', { data: b64('more words') });
    await run(s.token, 'save_file', {});
    expect(await text('Plan.docx')).toBe('newer work');
    expect(await text('Plan (copy from phone).docx')).toBe('an earlier copy');
    expect(await text('Plan (copy from phone 2).docx')).toMatch(/^more words .*inserted/);
  });

  it('leaves its own copy alone once someone else has opened or changed it, and starts another', async () => {
    const from = await phoneEndsWithTyping();
    await writeFile(file, 'newer work');
    const { s } = await phoneReturns(from);
    const copy = path.join(dir, 'docs', 'Plan (copy from phone).docx');
    await writeFile(copy, 'corrected on the computer');
    await run(s.token, 'write_editor_bin', { data: b64('more words') });
    expect(await run(s.token, 'save_file', {})).toBe('copy:Plan (copy from phone 2).docx');
    expect(await text('Plan (copy from phone).docx')).toBe('corrected on the computer');
    const second = await sessions.open(path.join(dir, 'docs', 'Plan (copy from phone 2).docx'), 1);
    await run(s.token, 'write_editor_bin', { data: b64('last words') });
    expect(await run(s.token, 'save_file', {})).toBe('copy:Plan (copy from phone 3).docx');
    await sessions.close(second.token);
  });

  it('never writes over a file that changed while its session was still alive, and offers nothing back afterwards', async () => {
    const s = await sessions.open(file, -1);
    await run(s.token, 'open_file', {});
    await run(s.token, 'recovery_begin', { docType: 'word' });
    await writeFile(file, 'newer work');
    await run(s.token, 'save_changes', { changes: ['a'], deleteIndex: null });
    await run(s.token, 'write_editor_bin', { data: b64('phone words') });
    expect(await run(s.token, 'save_file', {})).toBe('copy:Plan (copy from phone).docx');
    expect(await text('Plan.docx')).toBe('newer work');
    await sessions.close(s.token);
    expect(await readdir(journals)).toEqual([]);
  });

  it('a returned phone whose file then changes leaves another editor’s unsaved typing alone', async () => {
    const from = await phoneEndsWithTyping();
    const other = await sessions.open(file, 1);
    await run(other.token, 'open_file', {});
    await run(other.token, 'recovery_begin', { docType: 'word' });
    await run(other.token, 'save_changes', { changes: ['theirs'], deleteIndex: null });
    await sessions.close(other.token);
    const { s } = await phoneReturns(from);
    await writeFile(file, 'newer work');
    await run(s.token, 'write_editor_bin', { data: b64('more words') });
    expect(await run(s.token, 'save_file', {})).toMatch(/^copy:/);
    await run(s.token, 'recovery_discard', {});
    const logs = await Promise.all((await readdir(journals)).map((d) => readFile(path.join(journals, d, 'changes.log'), 'utf8')));
    expect(logs.join()).toContain('theirs');
  });

  it('offers, and never replays by itself, typing done after its version went into a copy', async () => {
    const s = await sessions.open(file, -1);
    await run(s.token, 'open_file', {});
    await run(s.token, 'recovery_begin', { docType: 'word' });
    await run(s.token, 'save_changes', { changes: ['a'], deleteIndex: null });
    await writeFile(file, 'newer work');
    await run(s.token, 'write_editor_bin', { data: b64('phone words') });
    await run(s.token, 'save_file', {});
    await run(s.token, 'save_changes', { changes: ['b'], deleteIndex: null });
    await sessions.close(s.token);
    expect(await offerRecovery(await realpath(file))).toBe(true);
  });

  it('keeps the unsaved typing another editor left behind', async () => {
    const from = await phoneEndsWithTyping();
    const other = await sessions.open(file, 1);
    await run(other.token, 'open_file', {});
    await run(other.token, 'recovery_begin', { docType: 'word' });
    await run(other.token, 'save_changes', { changes: ['theirs'], deleteIndex: null });
    await sessions.close(other.token);
    const { s } = await phoneReturns(from);
    await run(s.token, 'recovery_discard', {});
    const logs = await Promise.all((await readdir(journals)).map((d) => readFile(path.join(journals, d, 'changes.log'), 'utf8')));
    expect(logs.join()).toContain('theirs');
    expect(logs.join()).not.toContain('"a"');
  });

  it('knows its own last save, even one whose answer never arrived', async () => {
    const first = await sessions.open(file, -1);
    await run(first.token, 'open_file', {});
    await run(first.token, 'write_editor_bin', { data: b64('saved words, longer than before') });
    await run(first.token, 'save_file', {});
    await sessions.close(first.token);
    expect((await phoneReturns(first.token)).saved).toBe('ok');
  });

  it('saves into the file again once the editor has opened it afresh, even on the same session', async () => {
    const from = await phoneEndsWithTyping();
    await writeFile(file, 'newer work');
    const { s } = await phoneReturns(from);
    await run(s.token, 'open_file', {});
    await run(s.token, 'write_editor_bin', { data: b64('typed after') });
    expect(await run(s.token, 'save_file', {})).toBe('ok');
    expect(await text('Plan.docx')).toMatch(/^typed after/);
    expect(await text('Plan (copy from phone).docx')).toMatch(/^phone words/);
  });

  it('offers nothing old after two sessions ended before a save', async () => {
    const from = await phoneEndsWithTyping();
    const between = await sessions.open(file, -3);
    await run(between.token, 'open_file', { resume: from });
    await sessions.close(between.token);
    expect((await phoneReturns(between.token)).saved).toBe('ok');
    expect(await text('Plan.docx')).toMatch(/inserted/);
    expect(await readdir(journals)).toEqual([]);
  });

  it('refuses rather than guesses when nothing is known of the old session, or it was for another file', async () => {
    const before = await stat(file);
    await expect(phoneReturns('0'.repeat(32))).rejects.toThrow(/no longer has what it needs/);
    const from = await phoneEndsWithTyping();
    file = path.join(dir, 'docs', 'Other.docx');
    await writeFile(file, 'other');
    await expect(phoneReturns(from)).rejects.toThrow(/no longer has what it needs/);
    expect((await stat(path.join(dir, 'docs', 'Plan.docx'))).mtimeMs).toBe(before.mtimeMs);
  });
});
