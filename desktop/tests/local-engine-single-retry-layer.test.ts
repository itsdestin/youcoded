// ONE layer retries a failed load: the AI SDK's own 5xx retry re-loads the model and restarts the loading bar, so it
// stays off. A source scan, since the SDK call is built inline.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('the local engine is retried in one place', () => {
  it("the main chat request turns the AI SDK's own retries off for every provider, the local engine included", () => {
        // Every provider: the harness ladder is the only retry layer and honours Retry-After.
    const src = fs.readFileSync(path.join(__dirname, '../src/main/harness/harness-session.ts'), 'utf8');
    expect(src).toMatch(/\n\s+maxRetries: 0,\n/);
    expect(src).not.toMatch(/providerType === 'local-engine' \? \{ maxRetries: 0 \}/);
  });
});
