import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { savePastedText } from '../src/main/pasted-text';
import { sweepOldUploads } from '../src/main/upload-store';
import { MAX_UPLOAD_BYTES } from '../src/shared/upload-limits';
import { isPastedTextPath } from '../src/shared/pasted-text';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pasted-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const age = (file: string, days: number) => {
  const then = new Date(Date.now() - days * 24 * 3600_000);
  fs.utimesSync(file, then, then);
};

describe('savePastedText', () => {
  it('writes the words, newlines and all, under a name the app picks', async () => {
    const file = await savePastedText('one\n\ttwo\n', dir);
    expect(file && isPastedTextPath(file)).toBe(true);
    expect(fs.readFileSync(file!, 'utf8')).toBe('one\n\ttwo\n');
  });
  it('refuses what is not text, or too big', async () => {
    expect(await savePastedText(42, dir)).toBeNull();
    expect(await savePastedText('', dir)).toBeNull();
    expect(await savePastedText('x'.repeat(MAX_UPLOAD_BYTES + 1), dir)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('the phone upload folder keeps a paste longer than other attachments', () => {
  it('after a day: the picture goes, the paste stays; after a month both are gone', async () => {
    const paste = path.join(dir, '1700000000000-youcoded-paste.txt');
    const picture = path.join(dir, '1700000000000-photo.png');
    fs.writeFileSync(paste, 'words'); fs.writeFileSync(picture, 'png');
    age(paste, 1); age(picture, 1);
    await sweepOldUploads(dir);
    expect(fs.existsSync(picture)).toBe(false);
    expect(fs.existsSync(paste)).toBe(true);
    age(paste, 31);
    await sweepOldUploads(dir);
    expect(fs.existsSync(paste)).toBe(false);
  });
});
