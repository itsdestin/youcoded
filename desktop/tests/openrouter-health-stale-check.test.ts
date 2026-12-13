// A slow check of an old key must not write its verdict onto a newly saved key.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { OpenRouterHealth } from '../src/main/providers/openrouter-health';

describe('OpenRouterHealth.check racing a key save', () => {
  it('drops the old key verdict when adoptOrClear ran during the check', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-orhealth-'));
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const fetch = async () => { await gate; return new Response('{}', { status: 401 }); };
    const h = new OpenRouterHealth({ dir: root, fetch: fetch as any, now: () => 1 });
    const p = h.check('https://openrouter.ai/api/v1', 'old-key', 'ref1');
    h.adoptOrClear('ref1', 'new-key');
    release();
    await p;
    expect(h.get('ref1')).toBeUndefined();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
