// @vitest-environment jsdom
// A tag create/rename/delete whose request REJECTS (dropped phone connection) must still re-read the list and say "Couldn't ...".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useTagRegistry, __resetTagRegistryForTests } from '../src/renderer/hooks/useTagRegistry';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

let list: ReturnType<typeof vi.fn>;
let notices: string[];
const onNotice = (e: Event) => notices.push((e as CustomEvent).detail.message);
beforeEach(() => {
  __resetTagRegistryForTests();
  notices = [];
  window.addEventListener(APP_NOTICE_EVENT, onNotice);
  list = vi.fn().mockResolvedValue([]);
  const boom = () => vi.fn().mockRejectedValue(new Error('timed out'));
  (window as any).claude = { tags: { list, create: boom(), update: boom(), delete: boom() }, on: {} };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { window.removeEventListener(APP_NOTICE_EVENT, onNotice); cleanup(); vi.restoreAllMocks(); });

describe('tag registry mutations that reject', () => {
  it.each([
    ['create', (r: any) => r.create('x', 'tag-gray'), "Couldn't create the tag."],
    ['update', (r: any) => r.update('t1', { label: 'y' }), "Couldn't save the tag."],
    ['remove', (r: any) => r.remove('t1'), "Couldn't delete the tag."],
  ])('%s announces and re-reads instead of throwing', async (_n, run, msg) => {
    const { result } = renderHook(() => useTagRegistry());
    await act(async () => {});
    const before = list.mock.calls.length;
    await act(async () => { await expect(run(result.current)).resolves.toBeFalsy(); });
    expect(list.mock.calls.length).toBeGreaterThan(before);
    expect(notices).toContain(msg);
  });
});
