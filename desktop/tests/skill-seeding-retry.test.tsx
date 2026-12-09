// @vitest-environment jsdom
// A default favorite whose save failed must be retried on the next load, not marked done.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { SkillProvider } from '../src/renderer/state/skill-context';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('first-run favorite seeding', () => {
  it('records only the ids that saved, so a failed one is retried next load', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    });
    const setFavorite = vi.fn()
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValue(undefined);
    (globalThis as any).window.claude = {
      skills: {
        list: vi.fn().mockResolvedValue([]),
        getFavorites: vi.fn().mockResolvedValue([]),
        getChips: vi.fn().mockResolvedValue([]),
        getCuratedDefaults: vi.fn().mockResolvedValue(['a', 'b']),
        setFavorite,
      },
    };
    render(<SkillProvider><div /></SkillProvider>);
    await waitFor(() => expect(setFavorite).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(JSON.parse(store.get('youcoded-seeded-favorites') ?? '[]')).toEqual(['b']));
  });
});
