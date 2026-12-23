// The first copy of a project that has large files: the copy brings their notes, and they follow (files/large-fetch.ts).
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { jobRig, CHAT } from './fetch-rig';

describe('copying a project with large files', () => {
  it('the copy succeeds without them, says how much follows, and never writes a note into the folder', async () => {
    const r = await jobRig({ extraA: { largeFileBytes: 4000 } });
    const video = randomBytes(50_000);
    fs.writeFileSync(path.join(r.folderA, 'v.mp4'), video);
    fs.writeFileSync(path.join(r.folderA, 'a.txt'), 'hello\n');
    fs.mkdirSync(path.join(r.folderA, 'dist'));
    fs.writeFileSync(path.join(r.folderA, 'dist', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    fs.writeFileSync(path.join(r.folderA, 'dist', 'built.bin'), randomBytes(50_000));
    const info = await r.fetcher.facts(CHAT);
    expect(info).toMatchObject({ ok: true });
    const facts = (info as { facts: { bytes: number; destination: string; files: number } }).facts;
    expect(facts.bytes).toBeLessThan(10_000);
    expect((facts as { later?: number }).later).toBe(video.length);   // and not the build output
    const started = await r.fetcher.start(CHAT);
    expect(started).toMatchObject({ ok: true });
    await r.fetcher.idle();
    expect(r.events.filter((e) => e.type === 'failed')).toEqual([]);
    expect(r.registered).toHaveLength(1);
    expect(fs.readFileSync(path.join(facts.destination, 'a.txt'), 'utf8')).toBe('hello\n');
    expect(fs.existsSync(path.join(facts.destination, 'v.mp4'))).toBe(false);
    expect(fs.existsSync(path.join(facts.destination, 'dist'))).toBe(false);
  }, 600_000);
});
