// @vitest-environment jsdom
// The theme switch is offered only to a paired person, and a project with newer files elsewhere says so.
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ThemeSyncRow, THEME_SYNC_TITLE } from '../src/renderer/components/appearance/ThemeSyncRow';
import { projectProblems } from '../src/renderer/components/mesh/SyncProblems';
import { problemWords } from '../src/renderer/components/mesh/mesh-words';

afterEach(() => { cleanup(); delete (window as any).claude; });

const bridge = (devices: unknown[], set = vi.fn()) => {
  (window as any).claude = { mesh: { state: async () => ({ on: true, inSet: true, devices }) }, appearance: { get: async () => ({}), set } };
  return set;
};

describe('the theme switch', () => {
  it('starts off and saves the choice', async () => {
    const set = bridge([{ isThis: true }, { isThis: false }]);
    render(<ThemeSyncRow />);
    const toggle = await screen.findByRole('switch', { name: THEME_SYNC_TITLE });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(set).toHaveBeenCalledWith({ themeSync: true });
  });
  it('is not offered to a device on its own', async () => {
    bridge([{ isThis: true }]);
    const view = render(<ThemeSyncRow />);
    await waitFor(() => expect(view.container.textContent).toBe(''));
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('newer files on a device that is off', () => {
  it('names that device, and is not a red problem', () => {
    const p = projectProblems([{ project: 'p', name: 'notes', folder: '/n', items: [{ reason: 'newer-files-elsewhere', device: 'aaaaaaaa', at: 0 }], chatIds: [] } as any], '/n', new Map([['aaaaaaaa', 'Desktop']]))!;
    expect(p.behind).toBe(problemWords.newerElsewhere('Desktop'));
    expect(p.red).toBe(false);
  });
});
