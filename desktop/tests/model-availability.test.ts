// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { unavailableReason, useClaudeStatus, type AvailabilityData } from '../src/renderer/components/model/availability';
import type { ModelChoice } from '../src/renderer/components/model/ModelPicker';
import type { ClaudeAccountStatus } from '../src/shared/claude-account-types';

// Claude models grey out only on a DEFINITE "not signed in" from Claude Code's live answer. The setup wizard's saved
// state answers a bare {currentStep:'COMPLETE'} after first launch and must not be read as signed out.

const OPUS: ModelChoice = { runtime: 'claude', alias: 'opus[1m]' };

const data = (claudeStatus: ClaudeAccountStatus | null): AvailabilityData =>
  ({ providers: [], catalog: [], claudeStatus });

describe('the model menu and Claude Code', () => {
  it('a signed-in install can run Opus', () => {
    expect(unavailableReason(OPUS, data({ state: 'signed-in', plan: 'max', apiKey: false }))).toBeNull();
  });

  it('an API-key install can run Opus too', () => {
    expect(unavailableReason(OPUS, data({ state: 'signed-in', apiKey: true }))).toBeNull();
  });

  it('THE REGRESSION: no answer yet must not grey out a working install', () => {
    // Null is the first-frames state, before the probe returns. Greying here is
    // what the user saw and reported.
    expect(unavailableReason(OPUS, data(null))).toBeNull();
  });

  it('THE REGRESSION: an unreadable answer must not grey out a working install', () => {
    expect(unavailableReason(OPUS, data({ state: 'unknown' }))).toBeNull();
  });

  it('a definite signed-out greys the row and says why', () => {
    expect(unavailableReason(OPUS, data({ state: 'signed-out' }))).toBe('Sign in to use');
  });

  it('a missing binary gets its own words — signing in would not fix it', () => {
    expect(unavailableReason(OPUS, data({ state: 'not-installed' }))).toBe('Claude Code not installed');
  });

  it('a retired alias is still reported as retired, whatever the sign-in says', () => {
    const gone: ModelChoice = { runtime: 'claude', alias: 'opus-3' };
    expect(unavailableReason(gone, data({ state: 'signed-in', apiKey: false }))).toBe('No longer available');
  });

  it('Claude Code\'s sign-in has no bearing on another provider\'s models', () => {
    // Regression guard for the reverse mistake: a signed-out Claude must not
    // grey out an OpenRouter or local model.
    const other: ModelChoice = { runtime: 'native', providerId: 'openrouter', modelId: 'x/y' };
    const d: AvailabilityData = {
      providers: [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }],
      catalog: [{ id: 'x/y', providerId: 'openrouter', label: 'Y' }],
      claudeStatus: { state: 'signed-out' },
    };
    expect(unavailableReason(other, d)).toBeNull();
  });
});

describe('useClaudeStatus: where the menu gets the sign-in answer', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  // firstRun is a getter so any read of the setup wizard's notes is counted, not just a call to it.
  function stub(answer: () => Promise<unknown>) {
    const reads = { firstRun: 0 };
    (window as any).claude = {
      claudeCode: { status: answer },
      get firstRun() { reads.firstRun++; return { getState: async () => ({ currentStep: 'COMPLETE' }) }; },
    };
    return reads;
  }

  it('asks Claude Code itself and never reads the setup wizard\'s notes', async () => {
    // Main answers the wizard with a bare {currentStep:'COMPLETE'} on every launch after the first; reading it
    // as a sign-in answer once greyed out every Claude model on a working install.
    const reads = stub(async () => ({ state: 'signed-in', apiKey: true }));
    const { result } = renderHook(() => useClaudeStatus());
    await waitFor(() => expect(result.current.status).toEqual({ state: 'signed-in', apiKey: true }));
    expect(reads.firstRun).toBe(0);
  });

  it.each([
    ['nothing', undefined],
    ['a refusal', { ok: false, error: 'x' }],
    ['a shape from a future version', { state: 'rate-limited' }],
  ])('an answer of %s is "unknown", never "signed out"', async (_label, answer) => {
    stub(async () => answer);
    const { result } = renderHook(() => useClaudeStatus());
    await waitFor(() => expect(result.current.status).toEqual({ state: 'unknown' }));
  });

  it('a failed ask is "unknown" too', async () => {
    stub(async () => { throw new Error('no answer'); });
    const { result } = renderHook(() => useClaudeStatus());
    await waitFor(() => expect(result.current.status).toEqual({ state: 'unknown' }));
  });

  it('a definite signed-out is kept', async () => {
    stub(async () => ({ state: 'signed-out' }));
    const { result } = renderHook(() => useClaudeStatus());
    await waitFor(() => expect(result.current.status).toEqual({ state: 'signed-out' }));
  });
});

describe('Antigravity rows', () => {
  const rows = (ids: string[], status = 'ready') => ids.map((id) => ({ id, providerId: 'antigravity', label: id, agy: { status } }));
  const d = (catalog: AvailabilityData['catalog']): AvailabilityData => ({ providers: [], catalog, claudeStatus: null });
  it('a model agy no longer lists is "No longer available", like a retired Claude alias', () => {
    expect(unavailableReason({ runtime: 'antigravity', modelId: 'gone' }, d(rows(['a', 'b'])))).toBe('No longer available');
  });
  it('a listed model, the default (no id), and an unknown list (stand-in row) stay pickable', () => {
    expect(unavailableReason({ runtime: 'antigravity', modelId: 'a' }, d(rows(['a', 'b'])))).toBeNull();
    expect(unavailableReason({ runtime: 'antigravity' }, d(rows(['a'])))).toBeNull();
    const stand = [{ id: '', providerId: 'antigravity', label: 'Antigravity', agy: { status: 'unknown', placeholder: true } }];
    expect(unavailableReason({ runtime: 'antigravity', modelId: 'a' }, d(stand))).toBeNull();
    expect(unavailableReason({ runtime: 'antigravity', modelId: 'a' }, d([]))).toBeNull();
  });
  it('a signed-out status is reported first', () => {
    expect(unavailableReason({ runtime: 'antigravity', modelId: 'gone' }, d(rows(['a'], 'signed-out')))).toBe('Sign in to use');
  });
});
