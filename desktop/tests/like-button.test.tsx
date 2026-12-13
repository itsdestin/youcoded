// @vitest-environment jsdom
// like-button.test.tsx
// Tests for the LikeButton component — optimistic update, server reconciliation,
// and signed-out guard behavior.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';

import * as AuthContextModule from '../src/renderer/state/account-context';
import LikeButton from '../src/renderer/components/marketplace/LikeButton';

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Build and assign a fresh window.claude mock. Returns the likeTheme mock fn for assertions. */
function setupApiMock(likeThemeMock: ReturnType<typeof vi.fn>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = {
    marketplaceApi: {
      likeTheme: likeThemeMock,
    },
  };
}

function mockAuth(signedIn: boolean) {
  vi.spyOn(AuthContextModule, 'useAccount').mockReturnValue({
    signedIn,
    user: signedIn ? { id: 'github:1', login: 'u', avatar_url: '' } : null,
    signInPending: false,
    signInError: null,
    startSignIn: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
    updateProfile: vi.fn().mockResolvedValue(undefined),
    setHandle: vi.fn().mockResolvedValue(undefined),
    deleteAccount: vi.fn().mockResolvedValue(undefined),
  });
}

/** Helper: returns the heart button element */
function getHeartButton(container: HTMLElement) {
  return container.querySelector('button') as HTMLButtonElement;
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('LikeButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── Optimistic flip on click ─────────────────────────────────────────────────

  it('flips heart state immediately before API resolves (optimistic)', async () => {
    // Use a promise that we control — won't resolve until we say so
    let resolve!: (value: any) => void;
    const pending = new Promise<any>((res) => { resolve = res; });

    setupApiMock(vi.fn().mockReturnValue(pending));
    mockAuth(true);

    const { container } = render(
      <LikeButton themeId="my-theme" initialCount={5} initialLiked={false} />
    );

    const btn = getHeartButton(container);

    // Before click: aria-pressed = false (not liked)
    expect(btn.getAttribute('aria-pressed')).toBe('false');

    // Click — optimistic update fires synchronously before the API resolves
    await act(async () => {
      fireEvent.click(btn);
    });

    // After click, before API response: button should show liked state optimistically
    expect(btn.getAttribute('aria-pressed')).toBe('true');

    // Clean up: resolve the pending promise so no setState leaks after test
    await act(async () => {
      resolve({ ok: true, value: { liked: true } });
      await Promise.resolve();
    });
  });

  // The server's answer reconciles the optimistic flip (liked:false = server toggled
  // it back; 401 = revert to the pre-click state).
  it.each([
    ['stays liked when server returns {ok:true, value:{liked:true}}', { ok: true, value: { liked: true } }, 'true'],
    ['reverts to unliked when server returns {ok:true, value:{liked:false}}', { ok: true, value: { liked: false } }, 'false'],
    ['reverts to pre-click state when server returns {ok:false, status:401}', { ok: false, status: 401, message: 'Unauthorized' }, 'false'],
  ])('%s', async (_label, response, pressed) => {
    setupApiMock(vi.fn().mockResolvedValue(response));
    mockAuth(true);

    const { container } = render(
      <LikeButton themeId="my-theme" initialCount={5} initialLiked={false} />
    );

    await act(async () => {
      fireEvent.click(getHeartButton(container));
      await Promise.resolve();
    });

    expect(getHeartButton(container).getAttribute('aria-pressed')).toBe(pressed);
  });

  // ── Signed-out guard ─────────────────────────────────────────────────────────

  it('does NOT call the API, and does not flip the heart, when signed out', async () => {
    const likeTheme = vi.fn();
    setupApiMock(likeTheme);
    mockAuth(false);

    const { container } = render(
      <LikeButton themeId="my-theme" initialCount={5} initialLiked={false} />
    );

    await act(async () => {
      fireEvent.click(getHeartButton(container));
    });

    expect(likeTheme).not.toHaveBeenCalled();
    expect(getHeartButton(container).getAttribute('aria-pressed')).toBe('false');
  });

  // ── Stats-context reactivity (count sync after mount) ─────────────────────────

  it('updates count when initialCount prop changes (stats load after mount)', async () => {
    setupApiMock(vi.fn());
    mockAuth(false);

    const { rerender, container } = render(
      <LikeButton themeId="t" initialCount={0} />
    );

    // Initial render with 0 — count element should be empty (component hides 0)
    // The aria-label still reflects the count, which is the reliable assertion here
    expect(getHeartButton(container).getAttribute('aria-label')).toContain('0');

    // Stats context loads — re-render with the real count
    await act(async () => {
      rerender(<LikeButton themeId="t" initialCount={42} />);
    });

    // aria-label should now reflect the updated count
    expect(getHeartButton(container).getAttribute('aria-label')).toContain('42');
  });

  it('keeps the new count after the like request finishes (prop still stale)', async () => {
    setupApiMock(vi.fn().mockResolvedValue({ ok: true, value: { liked: true } }));
    mockAuth(true);
    const { container } = render(<LikeButton themeId="t" initialCount={5} />);
    const btn = getHeartButton(container);
    await act(async () => { fireEvent.click(btn); });
    expect(btn.getAttribute('aria-label')).toBe('Unlike (6)');
  });
});
