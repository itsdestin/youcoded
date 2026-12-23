// @vitest-environment jsdom
// "Add an API key" (and the like) inside Assistant settings switches to Cloud providers, which unmounts the page
// the link was on. A half-typed form there must not be thrown away without asking.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import AssistantSettingsRow from '../src/renderer/components/assistant-settings/AssistantSettings';
import { useAppPlaces } from '../src/renderer/hooks/useAppPlaces';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { forgetSpecialistForm } from '../src/renderer/components/SpecialistsSection';

const DEFAULTS = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('localStorage', queueBrowserStorage());
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    native: { supported: true },
    providers: { list: async () => [], catalog: async () => [] },
    assistants: { list: async () => ({ assistants: [], skipped: [] }), save: vi.fn(), remove: vi.fn() },
    specialists: {
      list: async () => ({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } }),
      getDelegatedModels: async () => ({ budget: null, frontier: null }),
    },
    linkedAgents: { list: async () => [] },
    models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
    on: { statusData: () => () => {} },
    off: () => {},
    firstRun: { getState: async () => ({ authMode: 'oauth', currentStep: 'COMPLETE' }) },
    search: { list: async () => [] },
    folders: { list: async () => [] },
    shell: { openExternal: () => {}, openPath: async () => '' },
    syncSpaces: { onEvent: () => () => {} },
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; vi.unstubAllGlobals(); });

/** The real flag and event wiring App uses. */
function Harness() {
  const places = useAppPlaces();
  const [defaults] = useState(DEFAULTS);
  return (
    <AssistantSettingsRow defaults={defaults} onDefaultsChange={() => {}}
      autoOpen={places.providersAutoOpen} autoOpenPage="cloud"
      onAutoOpenHandled={() => places.setProvidersAutoOpen(false)} />
  );
}

const followLink = () => fireEvent(window, new CustomEvent('youcoded:open-model-providers'));
const openPage = async (name: string) => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: /Assistant settings/ }));
  fireEvent.click(await screen.findByRole('button', { name }));
};
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const question = () => screen.queryByText('Discard your changes?');
const onCloud = () => screen.getByRole('button', { name: 'Cloud providers' }).getAttribute('aria-current') === 'page';

describe('a link to Cloud providers from a page with a half-typed form', () => {
  // A typed specialist form outlives its panel on purpose, so one test's form must not reach the next.
  afterEach(() => forgetSpecialistForm());

  it('asks before losing a new assistant, and Keep editing keeps it', async () => {
    await openPage('Your assistants');
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    type('Instructions', 'Quiz me.');
    followLink();
    expect(question()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Instructions')).toHaveValue('Quiz me.');
    expect(question()).toBeNull();
    // The dropped link is not held over to reopen the window later.
    expect(onCloud()).toBe(false);
  });

  it('goes to Cloud providers on Discard', async () => {
    await openPage('Your assistants');
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    type('Instructions', 'Quiz me.');
    followLink();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onCloud()).toBe(true);
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('a discarded specialist stays discarded', async () => {
    await openPage('Specialists');
    fireEvent.click(await screen.findByRole('button', { name: 'New specialist' }));
    type('Instructions', 'Find typos.');
    followLink();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Specialists' }));
    await screen.findByRole('button', { name: 'New specialist' });
    expect(screen.queryByDisplayValue('Find typos.')).toBeNull();
  });

  it('switches at once when the form is untouched', async () => {
    await openPage('Your assistants');
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    followLink();
    expect(question()).toBeNull();
    expect(onCloud()).toBe(true);
  });

  it('asks before losing a half-typed specialist', async () => {
    await openPage('Specialists');
    fireEvent.click(await screen.findByRole('button', { name: 'New specialist' }));
    type('Instructions', 'Find typos.');
    followLink();
    expect(question()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Instructions')).toHaveValue('Find typos.');
  });

  it('asks before losing a half-typed other-agent command', async () => {
    await openPage('Specialists');
    fireEvent.click(await screen.findByRole('button', { name: /Other agents/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add a command' }));
    type('Command', 'my-agent acp');
    followLink();
    expect(question()).not.toBeNull();
  });

  it('asks before losing a pasted web-search key', async () => {
    (window as any).claude.search.list = async () => [{ id: 'tavily', label: 'Tavily', hasKey: false }];
    await openPage('General');
    fireEvent.click(await screen.findByRole('button', { name: /^Add( a)? key$/i }));
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'tvly-123' } });
    followLink();
    expect(question()).not.toBeNull();
  });

  it('does not ask for a specialist that was only opened', async () => {
    (window as any).claude.specialists.list = async () => ({
      definitions: [{ id: 'docs', displayName: 'Docs Writer', description: 'd', charter: 'read-only', allowedTools: ['Read'], source: 'personal', grantScope: 'user', path: '/p/docs.md', warnings: [], offered: true }],
      skipped: [], folders: { personal: '/p', claudeUser: '/c' },
    });
    (window as any).claude.specialists.read = async () => ({ ok: true, draft: { name: 'Docs Writer', description: 'd', instructions: 'Write.', access: 'read-only', model: 'budget' } });
    await openPage('Specialists');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByDisplayValue('Write.');
    followLink();
    expect(question()).toBeNull();
    expect(onCloud()).toBe(true);
  });

  it('asks before the side list leaves a half-typed assistant', async () => {
    await openPage('Your assistants');
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    type('Instructions', 'Quiz me.');
    fireEvent.click(screen.getByRole('button', { name: 'Specialists' }));
    expect(question()).not.toBeNull();
    expect(screen.getByLabelText('Instructions')).toHaveValue('Quiz me.');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('asks before the phone back arrow leaves a half-typed assistant', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: query.includes('max-width: 519'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    await openPage('Your assistants');
    fireEvent.click(await screen.findByRole('button', { name: 'New assistant' }));
    type('Instructions', 'Quiz me.');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(question()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('button', { name: 'Specialists' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });
});
