// Card #333 round 3: ONE layer retries a failed local load. The AI SDK's own retry (default 2, on any 5xx) sits
// below the harness's ladder and re-asks the router - which re-loads the model and restarts the loading bar - so it
// must stay off for the local engine. A source scan, because the SDK call is built inline in a large method.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('the local engine is retried in one place', () => {
  it("the main chat request turns the AI SDK's own retries off for every provider, the local engine included", () => {
    // WHY every provider now (plan 2026-12-18 §4): the harness's own ladder is the only retry layer and honours Retry-After.
    const src = fs.readFileSync(path.join(__dirname, '../src/main/harness/harness-session.ts'), 'utf8');
    expect(src).toMatch(/\n\s+maxRetries: 0,\n/);
    expect(src).not.toMatch(/providerType === 'local-engine' \? \{ maxRetries: 0 \}/);
  });
});
