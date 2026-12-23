// @vitest-environment jsdom
// Pages and automations: ways in and words that must hold for someone on a phone, on another provider, or on an old Claude Code.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState, artifactReducer } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { PageFreshness } from '../src/renderer/components/pages/PageFreshness';
import { PageSettingsDialog } from '../src/renderer/components/pages/PageSettings';
import { AddFlow } from '../src/renderer/components/pages/sharing/PageAdd';
import RemoteAccessSettings from '../src/renderer/components/RemoteAccessSettings';
import { AutomationsView } from '../src/renderer/components/automations/AutomationsView';
import { refreshAutomations } from '../src/renderer/components/automations/use-automations';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { PAGE_DATA_TOOLS } from '../src/main/claude-code-pages-mcp';
import { KEY_REFUSED } from '../src/main/pages/page-socket';
import { pickAutomationModel } from '../src/shared/automation-model';
import { CLAUDE_CODE_OUTDATED } from '../src/shared/automation-types';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
  publishPages: vi.fn(),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; });

const page = (id: string, extra: object = {}) => ({ id, name: id, description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [] as any[], openSites: [], ...extra });
const narrow = () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
  window.matchMedia = (globalThis as any).matchMedia;
};

describe('a phone with no pages of one\'s own and no automations', () => {
  it('can still reach the list with Office and Automations', async () => {
    const before = window.matchMedia;
    narrow();
    snapshot.current = { pages: [page('builtin:office', { name: 'Office', home: { kind: 'builtin' } })], loaded: true, failed: false };
    (window as any).claude = { capabilities: {}, pages: {}, automations: { list: async () => [], onChanged: () => () => {} } };
    render(
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
      </ArtifactProvider>,
    );
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Show the page list' }));
    expect(screen.getByRole('button', { name: 'Show the page' })).toBeInTheDocument();
    expect(document.querySelector('aside')).not.toHaveAttribute('inert');
    window.matchMedia = before;
  });
});

describe('the freshness control', () => {
  const files = (level: string) => page('a', { connections: [{ id: 'f', kind: 'files', level, access: 'read', approved: true }] });
  it('is not shown for a page that only opens files you pick', () => {
    const view = render(<PageFreshness page={files('pick') as any} />);
    expect(view.container).toBeEmptyDOMElement();
  });
  it('stays for a page that keeps files you picked before, so it can read them again', () => {
    const view = render(<PageFreshness page={files('remember') as any} />);
    expect(view.getByRole('button', { name: 'Update a now' })).toBeInTheDocument();
  });
  it('has no stray dot when there are no words', () => {
    const view = render(<PageFreshness page={files('folder') as any} />);
    expect(view.getByRole('button', { name: 'Update a now' })).toBeInTheDocument();
    expect(view.container.textContent).toBe('');
  });
});

describe('page settings for a page that only uses files', () => {
  it('does not say it reaches nothing', async () => {
    (window as any).claude = { capabilities: {}, pageShare: { state: async () => ({ ok: true, mode: 'none' }), notes: async () => ({ ok: false }) }, automations: { list: async () => [], onChanged: () => () => {} } };
    render(<PageSettingsDialog page={page('a', { connections: [{ id: 'f', kind: 'files', level: 'folder', access: 'read', approved: true }] }) as any} onClose={() => {}} onConnect={() => {}} />);
    await act(async () => {});
    expect(screen.getByText('Files')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/reaches nothing/i);
  });
});

describe('opening Pages again', () => {
  const run = (...actions: any[]) => actions.reduce(artifactReducer, initialArtifactState);
  it('reopens the page last looked at', () => {
    const s = run({ type: 'PAGE_OPENED', pageId: 'a' }, { type: 'PAGE_VIEW_CLOSED' }, { type: 'PAGE_VIEW_OPENED' });
    expect(s.openPageId).toBe('a');
  });
  it('does not bring back a deleted page', () => {
    const s = run({ type: 'PAGE_OPENED', pageId: 'a' }, { type: 'PAGE_CLOSED' }, { type: 'PAGE_VIEW_CLOSED' }, { type: 'PAGE_VIEW_OPENED' });
    expect(s.openPageId).toBeNull();
  });
});

describe('adding a shared page', () => {
  it('opens the new copy', async () => {
    const ok = { ok: true, inspectId: 'i1', name: 'Money', description: '', version: 1, notReviewed: true, author: null, connects: [], programs: [], automations: [], minApp: '1.0.0', packageId: 'x', contentId: 'y', hasStarterData: false };
    (window as any).claude = { pageShare: { inspect: async () => ok, add: async () => ({ ok: true, pageId: 'personal:money-2' }) } };
    const store = createArtifactStore();
    store.dispatch({ type: 'PAGE_OPENED', pageId: 'personal:money' });
    render(<ArtifactProvider store={store}><AddFlow onClose={vi.fn()} onCreate={vi.fn()} screens={{ menu: 'm', paste: 'p', confirm: 'c' }} /></ArtifactProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Import a shared page/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'https://gist.github.com/a/b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Add Money');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(store.getState().openPageId).toBe('personal:money-2'));
  });
});

describe('Remote access opened from a page', () => {
  it('closes straight back, but not when opened from Settings', async () => {
    (window as any).claude = { capabilities: {} };
    const back = vi.fn();
    const view = render(<RemoteAccessSettings onReportIssue={() => {}} open autoOpen onAutoOpenHandled={() => {}} onLeave={back} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close Remote access' }));
    expect(back).toHaveBeenCalledTimes(1);
    view.rerender(<RemoteAccessSettings onReportIssue={() => {}} open onLeave={back} />);
    fireEvent.click(screen.getByText('Remote access'));
    fireEvent.click(screen.getByRole('button', { name: 'Close Remote access' }));
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe('words the assistant and the person are given', () => {
  it('says changing saved data presses nothing, and that files come through the files connection', () => {
    const d = PAGE_DATA_TOOLS.find((t) => t.name === 'UpdatePageData')!.description;
    expect(d).toMatch(/is not pressing a button/);
    expect(d).toMatch(/"files" connection/);
  });
  it('points a refused key at the button on the page', () => {
    expect(KEY_REFUSED).toMatch(/Paste a new key/);
    expect(KEY_REFUSED).not.toMatch(/remove this connection/);
  });
});

describe('the model a new automation starts on', () => {
  const providers = [{ id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true }];
  const catalog = [{ providerId: 'or', id: 'x/model', label: 'X Model' }];
  const base = { claudeUsable: false, providers, catalog, last: null };
  it('is the person\'s own provider when Claude cannot run', () => {
    expect(pickAutomationModel(base)).toEqual({ name: 'X Model', runsOn: { runtime: 'native', providerId: 'or', modelId: 'x/model' }, subscription: false });
  });
  it('follows the saved default for new chats', () => {
    expect(pickAutomationModel({ ...base, claudeUsable: true, startModel: { runtime: 'native', providerId: 'or', modelId: 'x/model' } }).runsOn).toMatchObject({ runtime: 'native' });
    expect(pickAutomationModel({ ...base, claudeUsable: true, startModel: { runtime: 'claude', alias: 'opus' } })).toMatchObject({ name: 'Claude Opus', runsOn: { runtime: 'claude', modelId: 'opus' } });
  });
  it('is Claude when it can run and nothing else was chosen', () => {
    expect(pickAutomationModel({ ...base, claudeUsable: true }).name).toBe('Claude Sonnet');
  });

  it('is what New automation opens on', async () => {
    (window as any).claude = {
      automations: { list: async () => [], onChanged: () => () => {}, onProposed: () => () => {}, runs: async () => [] },
      pages: { list: async () => [], onChanged: () => () => {} }, artifacts: { listProjectsIndex: async () => ({ ok: true, projects: [] }) },
      claudeCode: { status: async () => ({ state: 'signed-out' }) },
      providers: { list: async () => providers, catalog: async () => catalog },
      defaults: { get: async () => ({ model: 'sonnet' }) },
    };
    await act(async () => { await refreshAutomations(); });
    render(<ChatProvider><AutomationsView visible /></ChatProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'New automation' }));
    expect(await screen.findByText(/X Model/)).toBeInTheDocument();
  });
});

async function mount(runs: unknown[], install: () => unknown) {
    const job = { id: 'one', name: 'Note', instruction: 'Write it.', links: [], start: { kind: 'button', label: 'Run' }, model: 'Claude Sonnet', subscription: true, runsOn: { runtime: 'claude', modelId: 'sonnet' }, tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new', unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: {}, limit: 5, enabled: true, usage: { dollars: 0, tokens: 0 } };
    (window as any).claude = {
      automations: { list: async () => [job], onChanged: () => () => {}, onProposed: () => () => {}, runs: async () => runs },
      pages: { list: async () => [], onChanged: () => () => {} }, artifacts: { listProjectsIndex: async () => ({ ok: true, projects: [] }) },
      providers: { list: async () => [], catalog: async () => [] }, claudeCode: { status: async () => ({ state: 'signed-in' }), install },
    };
    await act(async () => { await refreshAutomations(); });
    render(<ChatProvider><AutomationsView visible /></ChatProvider>);
}

describe('a slow model lookup', () => {
  it('does not replace a job opened while it was waiting, and the button waits', async () => {
    let answer!: (v: unknown) => void;
    const job = { id: 'one', name: 'Note', instruction: 'Write it.', links: [], start: { kind: 'button', label: 'Run' }, model: 'Claude Sonnet', subscription: true, runsOn: { runtime: 'claude', modelId: 'sonnet' }, tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new', unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: {}, limit: 5, enabled: true, usage: { dollars: 0, tokens: 0 } };
    (window as any).claude = {
      automations: { list: async () => [job], onChanged: () => () => {}, onProposed: () => () => {}, runs: async () => [] },
      pages: { list: async () => [], onChanged: () => () => {} }, artifacts: { listProjectsIndex: async () => ({ ok: true, projects: [] }) },
      claudeCode: { status: () => new Promise((r) => { answer = r; }) }, providers: { list: async () => [], catalog: async () => [] },
    };
    await act(async () => { await refreshAutomations(); });
    render(<ChatProvider><AutomationsView visible /></ChatProvider>);
    const button = await screen.findByRole('button', { name: 'New automation' });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByText('Note'));
    await act(async () => { answer({ state: 'signed-in' }); });
    // A new automation has no runs, so the tab is only there on the saved one.
    expect(screen.getByRole('tab', { name: /^Runs/ })).toBeInTheDocument();
  });
});

describe('a run that failed because Claude Code is too old', () => {
  it('says so and offers to update it', async () => {
    const install = vi.fn(async () => ({ success: true }));
    await mount([{ id: 'r', when: 'Today', outcome: 'failed', summary: CLAUDE_CODE_OUTDATED, tokens: 0, seconds: 1 }], install);
    fireEvent.click(await screen.findByText('Note'));
    fireEvent.click(await screen.findByRole('tab', { name: /^Runs/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update Claude Code' }));
    await waitFor(() => expect(install).toHaveBeenCalled());
  });

  it('offers no button on a failure a later run has moved past', async () => {
    await mount([{ id: 'r2', when: 'Today', outcome: 'done', summary: 'Wrote it.', tokens: 0, seconds: 1 }, { id: 'r', when: 'Yesterday', outcome: 'failed', summary: CLAUDE_CODE_OUTDATED, tokens: 0, seconds: 1 }], vi.fn());
    fireEvent.click(await screen.findByText('Note'));
    fireEvent.click(await screen.findByRole('tab', { name: /^Runs/ }));
    await screen.findByText(CLAUDE_CODE_OUTDATED);
    expect(screen.queryByRole('button', { name: 'Update Claude Code' })).toBeNull();
  });
});
