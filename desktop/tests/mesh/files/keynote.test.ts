// Keynote presentations end in ".key" like secret key files. They sync; real key files stay on their device (plan 2026-12-22-mesh-nothing-stuck).
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';

const deck = (words: string): string => `PK\x03\x04 Index/Document.iwa ${words}\n`;
const PEM = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';

describe('files and folders named *.key', () => {
  it('a presentation travels, changes and goes like any file; a key file or a key folder never leaves', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'Talk.key', deck('one'));
    w.write('A', 'Old Talk.key/Index.zip', 'z\n'); w.write('A', 'Old Talk.key/Data/photo.jpg', 'j\n');
    w.write('A', 'server.key', PEM);
    w.write('A', 'archive.key', 'PK\x03\x04 just-a-zip.txt\n');
    w.write('A', 'certs.key/private.txt', PEM);
    await w.quiesce();
    expect(w.files('B')).toEqual(['Old Talk.key/Data/photo.jpg', 'Old Talk.key/Index.zip', 'Talk.key']);
    w.write('B', 'Talk.key', deck('two')); await w.quiesce();
    expect(w.read('A', 'Talk.key')).toBe(deck('two'));
    // changed on both at once: both versions are kept, as for any document
    w.write('A', 'Talk.key', deck('mine')); w.write('B', 'Talk.key', deck('yours')); await w.quiesce(); await w.quiesce();
    const talks = w.files('A').filter((f) => f.startsWith('Talk'));
    expect(talks.map((f) => w.read('A', f)).sort()).toEqual([deck('mine'), deck('yours')]);
    for (const f of talks) w.rm('A', f);
    w.rm('A', 'Old Talk.key/Data/photo.jpg'); w.rm('A', 'Old Talk.key/Index.zip');
    await w.quiesce(); await w.quiesce();
    expect(w.files('B')).toEqual([]);
    expect(w.read('A', 'server.key')).toBe(PEM);
    expect(w.read('A', 'certs.key/private.txt')).toBe(PEM);
  }, 600_000);
});
