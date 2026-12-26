// @vitest-environment jsdom
// PageHost between a page's `youcoded.inbox.list()` and main: only its own frame, only an allowed line.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { prepareHostedDocument } from '../src/renderer/components/pages/page-theme';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current, refreshPages: vi.fn().mockResolvedValue(undefined), setPagePinned: vi.fn(),
}));

let inbox: ReturnType<typeof vi.fn>;
let current: any;
function use(approved: boolean) {
  current = { id: 'p:board', name: 'Board', description: '', icon: 'page', home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: 1,
    connections: [{ id: 'inbox', kind: 'inbox', approved }], html: '<p>x</p>', data: null };
  snapshot.current.pages = [{ ...current, html: undefined }];
}
beforeEach(() => {
  inbox = vi.fn(async () => ({ ok: true, items: [] }));
  (window as any).claude = { pages: { get: vi.fn(async () => ({ ok: true, page: current })), list: vi.fn(async () => []), inbox } };
});
afterEach(() => { delete (window as any).claude; });

describe('a page asking what is waiting', () => {
  it('gets the call only once allowed', () => {
    const doc = (approved: boolean) => prepareHostedDocument('<p></p>', '', '', null, [{ kind: 'inbox', id: 'inbox', approved }]);
    expect(doc(true)).toContain('if (true) {\n    window.youcoded.inbox');
    expect(doc(false)).toContain('if (false) {\n    window.youcoded.inbox');
  });

  it('is answered from main for its own frame, and nobody else\'s', async () => {
    use(true);
    render(
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:board' }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
      </ArtifactProvider>,
    );
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    await act(async () => {});
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    const answers: any[] = [];
    (frame.contentWindow as Window).postMessage = ((m: unknown) => { answers.push(m); }) as Window['postMessage'];
    const say = (source: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data: { type: 'youcoded:inbox', id: 'i1' }, source: source as Window })); });
    await say(window);
    expect(inbox).not.toHaveBeenCalled();
    await say(frame.contentWindow);
    expect(inbox).toHaveBeenCalledWith('p:board');
    expect(answers.at(-1).result).toEqual({ ok: true, items: [] });
  });
});
