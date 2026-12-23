// @vitest-environment jsdom
// The project picker must not stay empty after one failed load (a phone asleep): that looks like having no
// projects.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FolderSwitcher from '../src/renderer/components/FolderSwitcher';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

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

// Only the buddy window adds a folder from here.
it('a folder that could not be added says so', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  list.mockResolvedValue(folders);
  (window as any).claude.dialog = { openFolder: vi.fn(async () => '/home/me/new') };
  (window as any).claude.folders.add = vi.fn(async () => { throw new Error('disk full'); });
  const said: string[] = [];
  const hear = (e: Event) => said.push((e as CustomEvent<{ message: string }>).detail.message);
  window.addEventListener(APP_NOTICE_EVENT, hear);
  await mount();
  await openList();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Browse for folder…' })); });
  window.removeEventListener(APP_NOTICE_EVENT, hear);
  expect(said).toEqual(["Couldn't add the folder."]);
});
