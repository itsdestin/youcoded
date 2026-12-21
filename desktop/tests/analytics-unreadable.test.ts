// An analytics file that cannot be understood holds the person's choice: it is never rewritten.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const home = vi.hoisted(() => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'an-')));
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home }));
vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' } }));

describe('an unreadable analytics file', () => {
  it('reads as off and is left as it is', async () => {
    const file = path.join(home, '.claude', 'youcoded-analytics.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '["from a newer app"]');
    const svc = await import('../src/main/analytics-service');
    expect(svc.getOptIn()).toBe(false);
    expect(() => svc.setOptIn(true)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('["from a newer app"]');
  });
});
