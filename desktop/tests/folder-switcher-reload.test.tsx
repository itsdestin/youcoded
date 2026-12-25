// @vitest-environment jsdom
// The project picker must not stay empty after one failed load (a phone asleep): that looks like having no
// projects.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FolderSwitcher from '../src/renderer/components/FolderSwitcher';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';

const folders = [{ path: '/home/me/proj', nickname: 'proj', addedAt: 1, exists: true }];
let list: ReturnType<typeof vi.fn>;

beforeEach(() => {
  list = vi.fn();
  (window as any).claude = {
    folders: { list },
    syncSpaces: { status: vi.fn(async () => null), onEvent: vi.fn(() => () => {}) },
  };
});

async function mount(value = '/home/me/proj') {
  render(<FolderSwitcher value={value} onChange={vi.fn()} />);
  await act(async () => {});
}
const openList = async () => { await act(async () => { fireEvent.click(screen.getAllByRole('button')[0]); }); };

describe('the project picker never stays silently empty', () => {
  it('a list that could not load says so and offers Retry, which loads it', async () => {
    list.mockRejectedValue(new Error('Request folders:list timed out'));
    await mount();
    await openList();
    expect(screen.getByText("Couldn't load your projects.")).toBeTruthy();
    list.mockResolvedValue(folders);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(screen.queryByText("Couldn't load your projects.")).toBeNull();
    expect(screen.getAllByText('proj').length).toBeGreaterThan(0);
  });

  it('opening the list asks again, so it is current without a remount', async () => {
    list.mockResolvedValueOnce([]).mockResolvedValue(folders);
    await mount('');
    await openList();
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('proj').length).toBeGreaterThan(0);
  });

  // The new-chat popups load saved defaults (often no folder) while the list loads; drawn together, the
  // popup sat on "Select folder..." and Create said to pick one.
  it('a defaults answer landing with the list does not leave the picker empty', async () => {
    let release!: (v: unknown) => void;
    list.mockReturnValue(new Promise((r) => { release = r; }));
    let setValue!: (v: string) => void;
    function Host() {
      const [value, set] = useState('');
      setValue = set;
      return <><output>{value}</output><FolderSwitcher value={value} onChange={set} /></>;
    }
    render(<Host />);
    await act(async () => { release(folders); await new Promise((r) => setTimeout(r, 0)); setValue(''); });
    expect(screen.getByRole('status').textContent).toBe('/home/me/proj');
  });

  it('a remote reconnect asks again', async () => {
    list.mockRejectedValueOnce(new Error('lost')).mockResolvedValue(folders);
    await mount();
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('a failed re-read keeps the list already shown, with no error over it', async () => {
    list.mockResolvedValueOnce(folders).mockRejectedValue(new Error('lost'));
    await mount();
    await openList();
    expect(screen.getAllByText('proj').length).toBeGreaterThan(0);
    expect(screen.queryByText("Couldn't load your projects.")).toBeNull();
  });
});

// The buddy's only way to add a folder: a list that cannot be saved must not swallow the pick.
describe('browsing for a folder', () => {
  it('uses the picked folder even when saving it to the list fails, and says so', async () => {
    list.mockResolvedValue(folders);
    (window as any).claude.folders.add = vi.fn(async () => { throw new Error('EACCES: permission denied'); });
    (window as any).claude.dialog = { openFolder: vi.fn(async () => '/home/me/new') };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onChange = vi.fn();
    render(<FolderSwitcher value="/home/me/proj" onChange={onChange} />);
    await act(async () => {});
    await openList();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browse for folder…' })); });
    expect(onChange).toHaveBeenCalledWith('/home/me/new');
    expect(screen.queryByRole('button', { name: 'Browse for folder…' })).toBeNull();
    warn.mockRestore();
  });
});
