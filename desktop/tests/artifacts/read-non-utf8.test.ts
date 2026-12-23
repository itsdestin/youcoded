import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readArtifactText } from '../../src/main/artifacts/read-service';
import { canEditArtifact } from '../../src/renderer/components/artifact-views/edit-permission';
import { EDIT_MAX_BYTES } from '../../src/shared/artifacts/editable-path-policy';

// Text in an older encoding is shown, and never editable: a save would write UTF-8 over its bytes for good.
describe('readArtifactText with non-UTF-8 text', () => {
  let root: string;
  const put = (name: string, bytes: Buffer) => writeFileSync(join(root, name), bytes);
  const read = (name: string, full = false): Promise<any> => readArtifactText(root, name, { full });
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'rs-nonutf8-'));
    mkdirSync(join(root, '.youcoded'));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const shownReadOnly = (res: any) => {
    expect(res).toMatchObject({ ok: true, binary: false, olderEncoding: true });
    expect(canEditArtifact(res, res.content, 'free')).toBe(false);
  };

  it('shows a Windows-1252 file (an Excel CSV export), read-only', async () => {
    // "café,“x”,€" as Excel on Windows writes it.
    put('latin.csv', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x93, 0x78, 0x94, 0x2c, 0x80, 0x0d, 0x0a]));
    const res = await read('latin.csv');
    expect(res.content).toBe('café,“x”,€\r\n');
    shownReadOnly(res);
  });

  it('shows a UTF-16 file with a byte-order mark, either byte order, read-only', async () => {
    const le = Buffer.from('﻿naïve\ttext\n', 'utf16le');
    put('le.txt', le);
    put('be.txt', Buffer.from(le).swap16());
    for (const name of ['le.txt', 'be.txt']) {
      const res = await read(name);
      expect(res.content).toBe('naïve\ttext\n');
      shownReadOnly(res);
    }
  });

  it('leaves UTF-8 text editable and real binary files binary', async () => {
    put('ok.txt', Buffer.from('café', 'utf8'));
    const good = await read('ok.txt');
    expect(good).toMatchObject({ binary: false, content: 'café' });
    expect(good.olderEncoding).toBeUndefined();
    put('blob.dat', Buffer.from([0x1f, 0x8b, 0x08, 0xe9, 0x01, 0x02, 0x03, 0xff]));
    put('zeros.dat', Buffer.from([0xff, 0x00, 0xe9, 0x41]));
    for (const name of ['blob.dat', 'zeros.dat']) expect(await read(name)).toMatchObject({ binary: true, content: null });
  });

  it('does the same for the first part of a large file, and for Load the whole file', async () => {
    const line = 'caf\xe9,1\n';
    put('big.csv', Buffer.from(line.repeat(Math.ceil((EDIT_MAX_BYTES + 100) / line.length)), 'latin1'));
    for (const full of [false, true]) {
      const res = await read('big.csv', full);
      expect(res.truncated).toBe(!full);
      expect(res.content.startsWith('café,1\ncafé,1\n')).toBe(true);
      expect(res.content.endsWith('\n')).toBe(true);
      shownReadOnly(res);
    }
    put('big16.txt', Buffer.from('﻿' + 'row\n'.repeat(EDIT_MAX_BYTES / 4), 'utf16le'));
    const wide = await read('big16.txt');
    expect(wide).toMatchObject({ truncated: true, binary: false });
    expect(wide.content.startsWith('row\nrow\n')).toBe(true);
    shownReadOnly(wide);
  });

  it('does not mistake a large UTF-8 file cut mid-character for an older encoding', async () => {
    put('utf8big.txt', Buffer.from('é'.repeat(EDIT_MAX_BYTES), 'utf8'));
    put('odd.txt', Buffer.from('a' + 'é'.repeat(EDIT_MAX_BYTES), 'utf8'));
    for (const name of ['utf8big.txt', 'odd.txt']) {
      const res = await read(name);
      expect(res.olderEncoding).toBeUndefined();
      expect(res.content.endsWith('é')).toBe(true);
    }
  });
});
