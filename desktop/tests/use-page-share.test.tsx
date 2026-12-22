// @vitest-environment jsdom
// Review 3, finding 12: with no page there is nothing to ask main about (Page settings mounts this hook while its dialog is closed).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { usePageShare } from '../src/renderer/components/pages/sharing/use-page-share';

afterEach(() => { delete (window as any).claude; });

describe('usePageShare', () => {
  it('asks main nothing while there is no page, and asks once the page is known', async () => {
    const state = vi.fn(async (id: string) => ({ ok: true as const, mode: 'none' as const, unpublished: false, installs: null, id }));
    (window as any).claude = { pageShare: { state } };
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => usePageShare(id), { initialProps: { id: null as string | null } });
    expect(state).not.toHaveBeenCalled();
    expect(result.current.view.kind).toBe('loading');
    rerender({ id: 'personal:money' });
    await waitFor(() => expect(result.current.view.kind).toBe('none'));
    expect(state).toHaveBeenCalledTimes(1);
    expect(state).toHaveBeenCalledWith('personal:money');
  });
});
