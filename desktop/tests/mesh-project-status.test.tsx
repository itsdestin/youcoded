// @vitest-environment jsdom
// One project, one status: its sync label says it (red only when the person must act or a file is not getting across), and a project whose folder is gone here is one row.
import { problemWords } from '../src/renderer/components/mesh/mesh-words';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ProjectHero } from '../src/renderer/components/project-view/ProjectHero';
import { ProjectSwitcher } from '../src/renderer/components/project-view/ProjectSwitcher';
import { resetSyncProblems } from '../src/renderer/state/sync-problems';

vi.mock('../src/renderer/platform', () => ({ getPlatform: () => 'electron', getCapabilities: () => ({ openInOs: true }) }));

const folder = '/home/d/YouCoded/Projects/notes';
const problems = (...reasons: string[]) => {
  (window as any).claude.mesh = {
    syncProblems: async () => ({ ok: true, canResetup: true, projects: [{ project: 'notes', name: 'notes', folder, items: reasons.map((reason) => ({ reason, at: 1 })), chatIds: [] }] }),
  };
};
const hero = async (over: Record<string, unknown> = {}) => {
  render(<ProjectHero {...({ project: { path: folder, name: 'notes' }, stats: { files: 1, conversations: 0, contextFiles: 0, activeLabel: 'today' }, repo: null,
    sync: { dot: { color: 'green', label: 'Syncs across your devices' }, spaceId: 'project:notes', lastSynced: null }, onOpenSwitcher: vi.fn(), onNewConversation: vi.fn(),
    onTurnOnSync: vi.fn(), onSyncNow: vi.fn(), onRenamed: vi.fn(), canRemove: false, onRemove: vi.fn(), ...over } as any)} />);
  await act(async () => {});
};

beforeEach(() => {
  resetSyncProblems();
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
  (window as any).claude = { shell: {}, folders: {}, syncSpaces: {} };
});
afterEach(cleanup);

describe('a project’s one status', () => {
  it('turns red and says why inside the label’s box, with no second mark', async () => {
    problems('project-root-gone:history-gone');
    await hero();
    expect(document.querySelector('[data-sync-problem-mark]')).toBeNull();
    fireEvent.click(screen.getByLabelText('Sync status: Sync problem'));
    expect(screen.getByRole('alert').textContent).toContain(problemWords.stopped);
    fireEvent.click(screen.getByText('Set up sync again'));
    expect(screen.getByText('Set up sync again?')).toBeTruthy();
  });
  it('stays Synced for a small notice, which waits inside the box', async () => {
    problems('trash-failed');
    await hero();
    fireEvent.click(screen.getByLabelText('Sync status: Synced'));
    expect(screen.getByText(problemWords.trashFailed)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('a file name Windows cannot save says what to rename, with no Report bug', async () => {
    (window as any).claude.mesh = { syncProblems: async () => ({ ok: true, canResetup: true, projects: [{ project: 'notes', name: 'notes', folder, items: [{ reason: 'windows-name', path: 'What? notes.md', to: 'What notes.md', at: 1 }], chatIds: [] }] }) };
    await hero();
    fireEvent.click(screen.getByLabelText('Sync status: Sync problem'));
    expect(screen.getByRole('alert').textContent).toContain(problemWords.windowsName('What? notes.md', 'What notes.md'));
    expect(screen.queryByText('Report bug')).toBeNull();
  });
  it('a failing save keeps the problem’s button beside it', async () => {
    problems('project-root-gone:history-gone');
    await hero({ sync: { dot: { color: 'red', label: 'x' }, spaceId: 'project:notes', lastSynced: null, errorMessage: 'The disk is full.' } });
    fireEvent.click(screen.getByLabelText('Sync status: Sync problem'));
    expect(screen.getByText(/The disk is full/)).toBeTruthy();
    fireEvent.click(screen.getByText('Set up sync again'));
    expect(screen.getByText('Set up sync again?')).toBeTruthy();
  });
  it('a missing folder another device still has is not red', async () => {
    problems('project-root-gone:missing');
    await hero({ elsewhere: 'Laptop' });
    expect(screen.getByLabelText('Sync status: Only on Laptop')).toBeTruthy();
  });
});

describe('a project whose folder is gone here, in the list', () => {
  const local = { id: '/home/d/Tax', path: '/home/d/Tax', name: 'Tax', missing: true, stats: {} } as any;
  const away = (here?: string) => [{ chatId: 'project:tax-id', name: 'Tax', devices: [{ name: 'Laptop', online: true }], bytes: null, available: true, files: 48, chats: 3, ...(here ? { here } : {}) }];
  const list = (a: ReturnType<typeof away>) => render(<ProjectSwitcher projects={[local]} activeId={null} onSelect={vi.fn()} onClose={vi.fn()} onAddProject={vi.fn()} away={a} />);
  it('is one row that says where the files are', () => {
    list(away('/home/d/Tax'));
    expect(screen.getAllByText('Tax')).toHaveLength(1);
    expect(screen.getByText('Only on Laptop')).toBeTruthy();
    expect(screen.queryByText('Folder missing')).toBeNull();
  });
  it('another project that only has the same name stays its own row', () => {
    list(away());
    expect(screen.getAllByText('Tax')).toHaveLength(2);
    expect(screen.getByText('Folder missing')).toBeTruthy();
  });
});
