// @vitest-environment jsdom
// A phone or browser reads the kept copy of an attached file in the app's own viewer (it has no other app to hand it to).
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachedFileViewer } from '../src/renderer/components/AttachedFileViewer';
import { showAttachedFile } from '../src/renderer/state/attached-file-store';

afterEach(() => { showAttachedFile(null); cleanup(); });

describe('the viewer for an attached file', () => {
  it('reads the copy and names the file; a file that cannot be read says so', async () => {
    const readBinary = vi.fn(async (p: string) => p.endsWith('gone.png') ? { ok: false, error: 'orphan' } : { ok: true, base64: btoa('\u0000\u0001') });
    (window as any).claude = { artifacts: { readBinary } };
    render(<AttachedFileViewer />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { showAttachedFile({ path: '/mesh/copy/gone.png', name: 'gone.png' }); });
    expect(screen.getByRole('dialog').textContent).toContain('This image no longer exists on disk.');
    await act(async () => { showAttachedFile({ path: '/mesh/copy/blob.zzz', name: 'blob.zzz' }); });
    expect(readBinary).toHaveBeenCalledWith('/mesh/copy/blob.zzz', { raw: true });
    expect(screen.getByRole('dialog').textContent).toContain('blob.zzz');
  });
});
