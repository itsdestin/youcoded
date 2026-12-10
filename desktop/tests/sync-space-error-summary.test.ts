// desktop/tests/sync-space-error-summary.test.ts
import { describe, it, expect } from 'vitest';
import { summarizeSpaceSyncError } from '../src/renderer/components/sync-space-error-summary';

describe('summarizeSpaceSyncError', () => {
  it('classifies a stale-lock / interrupted-write error as self-healing (no cause invented)', () => {
    const raw =
      "Sync merge could not complete for personal: fatal: Unable to create " +
      "'C:\\Users\\x\\.youcoded\\sync.git/index.lock': File exists. Another git " +
      "process seems to be running in this repository";
    const s = summarizeSpaceSyncError(raw);
    expect(s.interrupted).toBe(true);
    // It must NOT dump the raw git text as the summary.
    expect(s.summary).not.toContain('index.lock');
  });

  it('classifies a bare ref-lock collision as interrupted too', () => {
    const s = summarizeSpaceSyncError("fatal: Unable to create '.../refs/heads/main.lock': File exists");
    expect(s.interrupted).toBe(true);
  });

  it('an unknown error stays non-committal and points to the report path (no invented cause)', () => {
    const s = summarizeSpaceSyncError('fatal: some transport explosion we have never seen');
    expect(s.interrupted).toBe(false);
    // General but non-committal — no guessed cause.
    expect(s.summary).not.toContain('transport explosion');
  });

  it('empty / missing input is treated as a generic unknown error', () => {
    expect(summarizeSpaceSyncError('').interrupted).toBe(false);
    expect(summarizeSpaceSyncError(null).interrupted).toBe(false);
    expect(summarizeSpaceSyncError(undefined).summary.length).toBeGreaterThan(0);
  });
});

// Phase 2 (2026-07-22): coded errors are already plain-language by contract —
// the summarizer must pass them through, not flatten "reconnect your GitHub
// account" into the generic "unexpected problem" line. Gated on the code,
// never on matching prose.
describe('summarizeSpaceSyncError github-auth pass-through', () => {
  it("passes a 'github-auth'-coded message through verbatim", () => {
    const msg = 'GitHub sign-in expired — reconnect your GitHub account in the Sync settings';
    expect(summarizeSpaceSyncError(msg, 'github-auth')).toEqual({ interrupted: false, summary: msg });
  });

  it('other codes / no code keep the existing classification', () => {
    expect(summarizeSpaceSyncError('something exploded', 'some-other-code').interrupted).toBe(false);
    expect(summarizeSpaceSyncError("Unable to create '/x/index.lock': File exists").interrupted).toBe(true);
  });
});

// PR #276 review: the summarizer mapped neither corruption-family code, so both
// fell to the generic "keep retrying automatically" line — wrong, because
// corruption repair runs exactly ONCE per app launch (engine.ts healedSpaces
// guard). These pin that each cause gets its own message (not the generic retry
// promise) and that raw git text never leaks.
describe('summarizeSpaceSyncError corruption-family codes', () => {
  it("'repo-corrupt' is not interrupted and hides raw git text", () => {
    const raw = 'Sync data for project:x needs repair (git push: fatal: bad object HEAD)';
    const s = summarizeSpaceSyncError(raw, 'repo-corrupt');
    expect(s.interrupted).toBe(false);
    // Never raw git jargon.
    expect(s.summary).not.toContain('bad object');
  });

  it("'repo-repair-failed' is not interrupted and hides raw text", () => {
    const raw = 'Sync self-repair failed: no network for tier 2';
    const s = summarizeSpaceSyncError(raw, 'repo-repair-failed');
    expect(s.interrupted).toBe(false);
    expect(s.summary).not.toContain('no network for tier 2');
  });

  it('the coded branch wins even when the raw text contains an interrupted-lock marker', () => {
    // A corrupt repo's raw error can mention "Unable to create …" too — the
    // machine code must decide, never the prose.
    const s = summarizeSpaceSyncError("Sync data needs repair (git add: Unable to create '/x/index.lock')", 'repo-corrupt');
    expect(s.interrupted).toBe(false);
  });

  it('each cause gets its own message; corruption never falls back to the generic retry promise', () => {
    // WHY kept: a corrupt/repair-failed repo is NOT retried until restart, so sharing the unknown-error summary would be a false promise.
    const interrupted = summarizeSpaceSyncError("Unable to create '/x/index.lock': File exists").summary;
    const corrupt = summarizeSpaceSyncError('needs repair', 'repo-corrupt').summary;
    const repairFailed = summarizeSpaceSyncError('repair failed', 'repo-repair-failed').summary;
    const unknown = summarizeSpaceSyncError('fatal: never seen').summary;
    expect(new Set([interrupted, corrupt, repairFailed, unknown]).size).toBe(4);
    expect(corrupt).not.toBe(unknown);
    expect(repairFailed).not.toBe(unknown);
  });
});
