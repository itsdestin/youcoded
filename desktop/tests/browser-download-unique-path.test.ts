import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { uniquePath } from '../src/main/assistant-browser/browser-service';

describe('uniquePath', () => {
  it('gives concurrent same-named downloads different paths', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
    const [a, b, c] = await Promise.all([uniquePath(dir, 'report.pdf'), uniquePath(dir, 'report.pdf'), uniquePath(dir, 'report.pdf')]);
    expect(new Set([a, b, c]).size).toBe(3);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
