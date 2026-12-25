// WHY: cancelling during the connection check must not open the browser afterwards.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startSignIn, cancelSignIn } from '../src/renderer/state/provider-sign-in-store';

describe('cancel during connection check', () => {
  let release: (v: any) => void;
  const signIn = vi.fn(async () => false);
  beforeEach(() => {
    signIn.mockClear();
    (globalThis as any).window = {
      claude: {
        network: { check: () => new Promise((r) => { release = r; }) },
        chatgpt: { signIn, cancelSignIn: vi.fn() },
      },
    };
  });
  it('does not open the browser after Cancel', async () => {
    const p = startSignIn('chatgpt');
    cancelSignIn('chatgpt');
    release({ online: true });
    await p;
    expect(signIn).not.toHaveBeenCalled();
  });
});
