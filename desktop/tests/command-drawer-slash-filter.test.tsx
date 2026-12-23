// @vitest-environment jsdom
// Typing after "/" filters the command drawer WITHOUT re-rendering the App shell: the filter lives in a store
// only the drawer subscribes to. A sentinel stands in for the rest of the shell.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, act, within } from '@testing-library/react';
import { join } from 'node:path';
import { readSource } from './helpers/guard-scope';
import type { SkillEntry } from '../src/shared/types';

const picked = vi.fn();
const skills: SkillEntry[] = ['alpha', 'abacus', 'beta'].map((id) => ({
  id, displayName: id, description: `${id} description`, category: 'work',
  prompt: '', source: 'self', type: 'prompt', visibility: 'private',
}));
// Its NAME contains "plan", a Claude Code command the app does not list.
skills.push({ ...skills[0], id: 'writing-plans', displayName: 'Writing Plans', description: 'x' });
vi.mock('../src/renderer/state/skill-context', () => ({
  useSkills: () => ({
    drawerSkills: skills, drawerCommands: [], favorites: [], setFavorite: vi.fn(),
    chips: [], quickChips: [], installed: [],
  }),
}));
vi.mock('../src/renderer/state/marketplace-context', () => ({
  useMarketplace: () => ({ skillEntries: [] }),
}));

import { ChatProvider } from '../src/renderer/state/chat-context';
import InputBar from '../src/renderer/components/InputBar';
import CommandDrawer from '../src/renderer/components/CommandDrawer';
import { createDrawerFilterStore } from '../src/renderer/state/drawer-filter-store';

beforeAll(() => {
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (window as any).claude = { session: { sendInput: vi.fn() } };
});
afterEach(cleanup);

let shellRenders = 0;
function Sentinel() { shellRenders++; return null; }

// Mirrors App.tsx: the store is created once with useState, InputBar gets its
// setter as onDrawerSearch, the drawer gets the store. Open/close stay App state.
function Shell() {
  const [store] = useState(createDrawerFilterStore);
  const [open, setOpen] = useState(false);
  const [searchMode, setSearchMode] = useState(false);
  return (
    <ChatProvider>
      <Sentinel />
      <div data-testid="drawer"><CommandDrawer
        open={open} searchMode={searchMode} filterStore={store}
        onSelect={(s) => picked(s.id)} onSelectCommand={() => {}}
        onClose={() => { setOpen(false); store.set(undefined); }}
        onOpenManager={() => {}} onOpenMarketplace={() => {}}
      /></div>
      <InputBar
        sessionId="s1"
        onOpenDrawer={(sm) => { setSearchMode(sm); setOpen(true); if (!sm) store.set(undefined); }}
        onCloseDrawer={() => { setOpen(false); store.set(undefined); }}
        onDrawerSearch={store.set}
        onDrawerKey={store.key}
      />
    </ChatProvider>
  );
}

const typeInto = (box: HTMLElement, value: string) => act(() => { fireEvent.change(box, { target: { value } }); });

describe('slash search filters the command drawer', () => {
  it('shows the typed filter and matching skills, re-rendering only the drawer', () => {
    render(<Shell />);
    const box = screen.getByPlaceholderText('Message your assistant...');
    typeInto(box, '/');
    const rendersAfterOpen = shellRenders;
    typeInto(box, '/a');
    typeInto(box, '/ab');
    // The drawer mirrors what was typed and filters in the same render.
    const drawer = within(screen.getByTestId('drawer'));
    expect(drawer.getByText('/ab')).toBeInTheDocument();
    expect(drawer.getByText('abacus')).toBeInTheDocument();
    expect(drawer.queryByText('alpha')).toBeNull();
    expect(drawer.queryByText('beta')).toBeNull();
    typeInto(box, '/abc');
    expect(drawer.getByText('/abc')).toBeInTheDocument();
    // Opening the drawer is App state and may render the shell; the letters after it must not.
    expect(shellRenders).toBe(rendersAfterOpen);
  });

  it('arrows move through the matches, and Enter or Tab takes the marked one', () => {
    picked.mockClear();
    render(<Shell />);
    const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    const drawer = within(screen.getByTestId('drawer'));
    const marked = () => drawer.queryAllByRole('button').filter((b) => b.getAttribute('aria-current')).map((b) => b.querySelector('span')!.textContent);
    typeInto(box, '/');
    typeInto(box, '/a');
    expect(marked()).toEqual(['alpha']);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(marked()).toEqual(['abacus']);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(picked).toHaveBeenLastCalledWith('abacus');
    typeInto(box, '/al');
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(picked).toHaveBeenLastCalledWith('alpha');
  });

  it('Enter sends what was typed unless the arrows moved the outline', () => {
    picked.mockClear();
    render(<Shell />);
    const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    for (const typed of ['/plan', '/al']) {
      typeInto(box, '/');
      typeInto(box, typed);
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(picked).not.toHaveBeenCalled();
      expect(box.value).toBe('');
    }
  });

  it('leaves Enter to send when no name matches, or the name is typed in full', () => {
    picked.mockClear();
    render(<Shell />);
    const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    const drawer = within(screen.getByTestId('drawer'));
    typeInto(box, '/');
    // "description" matches every skill's description and no name.
    typeInto(box, '/description');
    expect(drawer.getAllByRole('button').some((b) => b.getAttribute('aria-current'))).toBe(false);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(picked).not.toHaveBeenCalled();
    expect(box.value).toBe('');
    typeInto(box, '/');
    typeInto(box, '/beta');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(picked).not.toHaveBeenCalled();
    expect(box.value).toBe('');
  });

  it('App wires the drawer filter through the store, not App state', () => {
    // WHY a source check: the real App shell cannot mount in a unit test, and the
    // regression this guards is someone moving the filter back into App's useState.
    const app = readSource(join(__dirname, '..', 'src', 'renderer', 'App.tsx'));
    expect(app).toMatch(/useState\(createDrawerFilterStore\)/);
    expect(app).toMatch(/filterStore=\{drawerFilterStore\}/);
    expect(app).toMatch(/onDrawerSearch=\{setDrawerFilter\}/);
    expect(app).toMatch(/onDrawerKey=\{drawerFilterStore\.key\}/);
    expect(app).not.toMatch(/\[drawerFilter, setDrawerFilter\]\s*=\s*useState/);
  });
});
