// @vitest-environment jsdom
// The project page's "Sync now" must say so when the sync only waited, rather than look like it did nothing.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { ProjectView } from '../src/renderer/components/project-view/ProjectView';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { SYNC_WAITING_MESSAGE } from '../src/shared/sync-waiting';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('../src/renderer/components/ScreenBand', () => ({ ScreenBand: () => null }));
// The hero's own pill and popover are covered by ProjectHero.test; here only what the page does with the press.
vi.mock('../src/renderer/components/project-view/ProjectHero', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ProjectHero: (p: any) => <button onClick={() => p.onSyncNow('project:proj')}>press sync</button>,
}));

const project = { id: 'p1', path: '/proj', name: 'Proj' } as any;
const said: string[] = [];
const hear = (e: Event) => said.push((e as CustomEvent).detail.message);
afterEach(() => { cleanup(); window.removeEventListener(APP_NOTICE_EVENT, hear); said.length = 0; });

async function press(syncNow: () => Promise<unknown>) {
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    artifacts: {
      listAllFiles: () => Promise.resolve({ ok: true, files: [] }), listFolder: () => Promise.resolve({ ok: false }),
      listProjectsIndex: () => Promise.resolve({ ok: true, projects: [project] }), onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')), get: () => Promise.resolve({ ok: false }),
      readBinary: () => Promise.resolve({ ok: false }), searchContent: () => Promise.resolve({ ok: true, hits: [] }),
    },
    project: { listConversations: () => Promise.resolve({ ok: true, conversations: [] }), listContext: () => Promise.resolve({ ok: true, groups: [] }), repoInfo: () => Promise.resolve(null) },
    syncSpaces: { status: () => Promise.reject(new Error('no sync in tests')), onEvent: () => () => {}, syncNow },
    tags: { list: () => Promise.resolve([]) },
    on: {},
  };
  window.addEventListener(APP_NOTICE_EVENT, hear);
  const value = { state: { projectViewOpen: true, activeArtifactBySession: {} } as any, dispatch: vi.fn() };
  const view = render(
    <ArtifactProvider value={value}>
      <ProjectView onNewConversation={vi.fn()} onResumeConversation={vi.fn() as any} settingsOpen={false} onToggleSettings={vi.fn()} />
    </ArtifactProvider>,
  );
  const button = await view.findByText('press sync');
  await act(async () => { fireEvent.click(button); });
}

describe('Project page, Sync now', () => {
  it('shows the sentence when the sync is still finishing an update', async () => {
    await press(() => Promise.reject(new Error(`Error invoking remote method 'syncspaces:sync-now': Error: ${SYNC_WAITING_MESSAGE}`)));
    expect(said).toEqual([SYNC_WAITING_MESSAGE]);
  });

  it.each([['it worked', () => Promise.resolve({ ok: true })], ['the phone refuses it', () => Promise.reject(new Error('remote-unsupported: syncspaces:sync-now'))]])(
    'says nothing when %s', async (_name, syncNow) => {
      await press(syncNow as () => Promise<unknown>);
      expect(said).toEqual([]);
    });
});
