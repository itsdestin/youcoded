// @vitest-environment jsdom
// A project file the engine will not fetch is said, with a way to try again.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { getProjectFile } from '../src/renderer/components/mesh/project-files';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

afterEach(() => { delete (window as any).claude; });

describe('a refused project download', () => {
  it('shows a notice naming the file, whose button asks again', async () => {
    const get = vi.fn(async () => ({ ok: false }));
    (window as any).claude = { mesh: { getProjectFile: get } };
    const said: any[] = [];
    const hear = (e: Event) => said.push((e as CustomEvent).detail);
    window.addEventListener(APP_NOTICE_EVENT, hear);
    await getProjectFile({ root: '/p', path: 'art/big.mov' } as any);
    window.removeEventListener(APP_NOTICE_EVENT, hear);
    expect(said).toHaveLength(1);
    expect(said[0].message).toContain('big.mov');
    said[0].action.onClick();
    expect(get).toHaveBeenCalledTimes(2);
  });
});
