// @vitest-environment jsdom
// Deleted and hand-edited files in the side panel: what the person is told and offered.
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

const saves = { savedAt: undefined as string | undefined };
vi.mock('../src/renderer/components/office/office-store', async (original) => ({
  ...await original<typeof import('../src/renderer/components/office/office-store')>(),
  useSaveState: () => ({ phase: 'saved', savedAt: saves.savedAt }),
}));
vi.mock('../src/renderer/components/artifact-views/docx-convert-jobs', () => ({
  convertDocx: () => ({ promise: Promise.resolve('<p>Ada Lovelace</p>'), cancel: () => {} }),
  DocxConvertTimeoutError: class extends Error {},
}));

import { ActiveArtifactView } from '../src/renderer/components/artifact-views/ActiveArtifactView';
import { FileVersionsDialog } from '../src/renderer/components/artifact-views/FileVersionsDialog';
import { DocxView } from '../src/renderer/components/artifact-views/DocxView';
import { MarkdownView } from '../src/renderer/components/artifact-views/MarkdownView';
import { CodeEditorView } from '../src/renderer/components/artifact-views/CodeEditorView';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ activeTheme: 'dark' }) }));

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(() => { cleanup(); saves.savedAt = undefined; delete (window as any).claude; });

const version = (reason: string) => ({ id: 'v1', at: new Date().toISOString(), reason, bytes: 4 });
const claude = (artifacts: object) => { (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, artifacts }; };

const view = (extra: object = {}) => (
  <ActiveArtifactView artifact={{ id: 'a1', kind: 'internal', path: 'plan.md', absolutePath: null } as any} content={null}
    contentState={{ phase: 'missing' }} onRetryRead={() => {}} projectRoot="/p" projectId="p1" projectName="P" sessionId="s1"
    onContentChange={() => {}} {...(extra as any)} />
);

describe('a deleted file', () => {
  it('drops Try again when an earlier version is offered', async () => {
    claude({ versions: async () => ({ ok: true, versions: [version('deleted')], missing: true, excluded: false }) });
    render(view());
    expect(await screen.findByRole('button', { name: 'Earlier versions' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it.each([
    ['assistant', /Recreate brings back an older version, from before the last change\./],
    ['deleted', /Recreate puts it back where it was\./],
  ])('says whether Recreate brings back the file as deleted (%s)', async (reason, words) => {
    claude({ versions: async () => ({ ok: true, versions: [version(reason)], missing: true, excluded: false }) });
    render(<FileVersionsDialog open onClose={() => {}} onRestored={() => {}} projectRoot="/p" artifactId="a" fileName="a.md" />);
    expect(await screen.findByText(words)).toBeTruthy();
  });
});

describe('a Word file', () => {
  it('is labelled as a plain preview', async () => {
    claude({ readBinary: async () => ({ ok: true, bytes: new Uint8Array(4) }) });
    render(<DocxView path="cv.docx" absolutePath="/p/cv.docx" content="" isEditable={false} />);
    expect(await screen.findByText(/Plain preview: layout and colours are not shown\./)).toBeTruthy();
  });

  it('records a hand edit once Office has saved it', async () => {
    const appendVersion = vi.fn(async () => ({ ok: true }));
    claude({ appendVersion, versions: async () => ({ ok: true, versions: [], missing: false, excluded: false }) });
    const at = () => view({ artifact: { id: 'd', kind: 'internal', path: 'cv.docx', absolutePath: null }, contentState: { phase: 'loading' } });
    const utils = render(at());
    expect(appendVersion).not.toHaveBeenCalled();
    saves.savedAt = '2026-12-23T10:00:00Z';
    await act(async () => { utils.rerender(at()); });
    expect(appendVersion).toHaveBeenCalledWith('/p', 's1', expect.objectContaining({ path: 'cv.docx', type: 'edit', author: 'user' }));
  });
});

describe('pressing Edit', () => {
  it('puts the cursor in a text file', () => {
    claude({});
    render(<MarkdownView path="/p/a.md" absolutePath="/p/a.md" content="hi" editing draft="hi" isEditable />);
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
  });
  it('puts the cursor in a code file', () => {
    claude({});
    const at = (editing: boolean) => <CodeEditorView path="/p/a.js" absolutePath="/p/a.js" content="x" editing={editing} draft="x" isEditable />;
    const utils = render(at(false));
    utils.rerender(at(true));
    expect(document.activeElement?.classList.contains('cm-content')).toBe(true);
  });
});
