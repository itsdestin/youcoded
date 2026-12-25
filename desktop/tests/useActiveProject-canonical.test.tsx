// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useActiveProject } from '../src/renderer/hooks/useActiveProject';

// A Windows folder with capitals must resolve to the indexed project (stored in
// canonical form: lowercase drive letter only), not the id-less stub.
describe('useActiveProject canonical match', () => {
  it('finds the indexed project for C:\\Users\\Destin\\MyProj', async () => {
    (window as any).claude = { artifacts: { listProjectsIndex: async () => ({
      ok: true, projects: [{ id: 'p1', name: 'MyProj', path: 'c:/Users/Destin/MyProj' }],
    }) } };
    const { result } = renderHook(() => useActiveProject('C:\\Users\\Destin\\MyProj\\', true));
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current!.id).toBe('p1');
  });
});
