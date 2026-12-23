// @vitest-environment jsdom
// The browser sign-in screen says why it is asking again, and offers a way on when the computer has no password.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { RemoteGate, type RemoteGateShim } from '../src/renderer/remote-gate';
import type { SavedKeySignInEvent } from '../src/renderer/remote-shim';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function gate(needsSetup: boolean) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ needsSetup }) })));
  let report: (e: SavedKeySignInEvent) => void = () => {};
  const shim = {
    installShim() {}, onConnectionStateChange() {}, onCredentialRefused() {}, retryLocalBridge() {},
    startSavedKeySignIn: (listener: (e: SavedKeySignInEvent) => void) => { report = listener; return !needsSetup; },
    retrySavedKeyNow() {}, stopSavedKeySignIn() {},
  } as unknown as RemoteGateShim;
  render(<RemoteGate isAndroid={false} loadShim={async () => shim} renderApp={() => null} />);
  await act(async () => {});
  return (e: SavedKeySignInEvent) => act(async () => { report(e); });
}

describe('the browser sign-in screen', () => {
  it.each(['revoked', 'unknown', 'invalid-credentials'])('a saved sign-in refused at page load (%s) says why it asks for the password', async (reason) => {
    const report = await gate(false);
    await report({ type: 'refused', reason });
    expect(screen.getByRole('status').textContent).toBe('This computer no longer accepts this device. Enter the password to connect again.');
  });

  it('a computer with no password set offers to reload once one is', async () => {
    await gate(true);
    expect(screen.getByRole('button', { name: 'Reload this tab' })).toBeTruthy();
  });
});
