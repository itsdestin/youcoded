import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseTranscriptPath } from '../src/main/transcript-page-source';

describe('which transcript file is tailed after a session starts', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpc-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const make = (name: string) => { const p = path.join(dir, name); fs.writeFileSync(p, '{}\n'); return p; };

  it('follows the reported file when it exists', () => {
    const reported = make('reported.jsonl'); const started = make('started.jsonl');
    expect(chooseTranscriptPath(reported, started)).toBe(reported);
  });
  it('falls back to the file the chat was started on when the reported file was never created (resume in another folder)', () => {
    const started = make('started.jsonl');
    expect(chooseTranscriptPath(path.join(dir, 'home-slug', 'x.jsonl'), started)).toBe(started);
  });
  it('keeps the reported path for a brand-new chat whose file does not exist yet', () => {
    const reported = path.join(dir, 'new.jsonl');
    expect(chooseTranscriptPath(reported, undefined)).toBe(reported);
    expect(chooseTranscriptPath(reported, path.join(dir, 'gone.jsonl'))).toBe(reported);
  });
});
