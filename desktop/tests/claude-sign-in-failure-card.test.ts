// @vitest-environment jsdom
// WHY: when Claude's login ends with an error the store must move to "failed" (the card's red
// "Signing in didn't finish" + Try again) instead of waiting out the 10-minute cap.
import { describe, it, expect, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { startSignIn, cancelSignIn, useSignInPhase } from '../src/renderer/state/provider-sign-in-store';

describe('Claude sign-in store: login ended with an error', () => {
  it('goes to failed with the backend sentence', async () => {
    const status = vi.fn().mockResolvedValue({ state: 'signed-out', signInFailed: 'Claude Code ended the sign-in before it finished.' });
    (window as any).claude = {
      network: { check: async () => ({ online: true }) },
      claudeCode: { signIn: async () => true, status, cancelSignIn: vi.fn() },
    };
    const { result } = renderHook(() => useSignInPhase('claude'));
    void startSignIn('claude');
    await waitFor(() => expect(result.current).toEqual({ phase: 'failed', message: 'Claude Code ended the sign-in before it finished.' }), { timeout: 4000 });
    cancelSignIn('claude');
  });
});
