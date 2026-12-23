// @vitest-environment jsdom
// A file panel's "Earlier versions" window belongs to the file it was opened for.
import { afterEach, describe, expect, it } from 'vitest';
import { renderHook, waitFor, act, cleanup } from '@testing-library/react';
import { useOfficeVersions } from '../src/renderer/components/office/use-office-edit-screen';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('the file panel\'s versions window', () => {
  it('does not come back by itself after the panel showed another file', async () => {
    (window as any).claude = { office: { status: async () => ({ available: true }) } };
    const view = renderHook(({ path }) => useOfficeVersions(path, () => {}), { initialProps: { path: '/w/a.docx' } });
    await waitFor(() => expect(view.result.current.open).not.toBeNull());
    act(() => view.result.current.open!());
    expect(view.result.current.dialog).not.toBeNull();
    view.rerender({ path: '/w/b.docx' });
    expect(view.result.current.dialog).toBeNull();
    view.rerender({ path: '/w/a.docx' });
    expect(view.result.current.dialog).toBeNull();
  });
});
