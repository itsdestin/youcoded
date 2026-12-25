// @vitest-environment jsdom
/**
 * The skills drawer never calls a failed load "No skills installed yet.": SkillProvider loads four lists in one
 * Promise.all, and a failure must not leave `installed` empty for the app run. Drives the REAL SkillProvider
 * (command-drawer-add-skills.test.tsx stubs the context).
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { render, cleanup, screen, act, fireEvent } from '@testing-library/react';

vi.mock('../src/renderer/state/marketplace-context', () => ({
  useMarketplace: () => ({ skillEntries: [] }),
}));

// The open chat's project skills reach the drawer through the chat's own record.
let inChat: unknown = null;
vi.mock('../src/renderer/state/chat-context', async (orig) => ({
  ...(await orig() as object),
  useSessionSelector: () => inChat,
}));

import CommandDrawer from '../src/renderer/components/CommandDrawer';
import { SkillProvider } from '../src/renderer/state/skill-context';

// jsdom has no ResizeObserver; useScrollFade needs one to mount.
beforeAll(() => {
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  }
});

function stub(list: ReturnType<typeof vi.fn>) {
  (window as any).claude = {
    skills: {
      list,
      getFavorites: vi.fn().mockResolvedValue([]),
      getChips: vi.fn().mockResolvedValue([]),
      getCuratedDefaults: vi.fn().mockResolvedValue([]),
      setFavorite: vi.fn().mockResolvedValue(undefined),
    },
  };
}

async function renderDrawer() {
  await act(async () => {
    render(
      <SkillProvider>
        <CommandDrawer
          open
          searchMode={false}
          onSelect={() => {}}
          onSelectCommand={() => {}}
          onClose={() => {}}
          onOpenManager={() => {}}
          onOpenMarketplace={() => {}}
        />
      </SkillProvider>,
    );
  });
}

describe('CommandDrawer — a skills load that failed is not "No skills installed yet."', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).claude;
    inChat = null;
  });

  it('says it could not load the skills, with Retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stub(vi.fn().mockRejectedValue(new Error("Error invoking remote method 'skills:list': Error: EACCES: permission denied")));
    await renderDrawer();

    expect(await screen.findByRole('alert')).toBeInTheDocument(); // the load-failure notice, with its Retry
    expect(screen.queryByText('No skills installed yet.')).toBeNull();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
  });

  it('Retry loads again, and a real empty result may then say "No skills installed yet."', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const list = vi.fn().mockRejectedValueOnce(new Error('not readable')).mockResolvedValue([]);
    stub(list);
    await renderDrawer();

    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Try again' })); });
    expect(await screen.findByText('No skills installed yet.')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('still says so when this project\u2019s own skills are listed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    inChat = { skills: [{ id: 'release-notes', label: 'release-notes', scope: 'project' }] };
    stub(vi.fn().mockRejectedValue(new Error('not readable')));
    await renderDrawer();

    expect(await screen.findByText(/couldn.t load/i)).toBeInTheDocument();
    expect(screen.getByText('Release Notes')).toBeInTheDocument();
  });
});
