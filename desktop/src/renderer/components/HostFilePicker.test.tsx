// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import HostFilePicker from './HostFilePicker';
import { hostPick, requestHostPick } from '../state/host-file-picker';

const folder = (path: string) => ({ name: path.split('/').pop()!, path, isFolder: true, itemCount: 2 });
const file = (path: string) => ({ name: path.split('/').pop()!, path, isFolder: false, sizeBytes: 5, mtimeMs: 1 });
const listing = (path: string, entries: unknown[]) => ({ ok: true, path, name: path.split('/').pop()!, trail: `Home › ${path.split('/').pop()}`, entries, truncated: false });
let api: Record<'places' | 'list' | 'search', ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api = {
    places: vi.fn(async () => ({ places: [folder('/h/Pictures')], recent: [file('/h/recent.md')] })),
    list: vi.fn(async (p: string) => listing(p, [folder(`${p}/Maps`), file(`${p}/a.png`)])),
    search: vi.fn(async () => listing('/h', [file('/h/found.txt')])),
  };
  (window as any).claude = { fs: api };
});
afterEach(() => { act(() => hostPick.get()?.answer([])); cleanup(); });

const ask = (pick: Parameters<typeof requestHostPick>[0]) => {
  let out!: Promise<string[]>;
  act(() => { out = requestHostPick(pick); });
  return out;
};
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

describe('choosing files', () => {
  it('"This device" runs the device picker inside the press and passes its files on', async () => {
    render(<HostFilePicker />);
    const fromDevice = vi.fn(async () => ['/tmp/up/shot.png']);
    const out = ask({ kind: 'files', fromDevice });
    fireEvent.click(screen.getByRole('menuitem', { name: 'This device' }));
    expect(fromDevice).toHaveBeenCalledTimes(1);
    await expect(out).resolves.toEqual(['/tmp/up/shot.png']);
    await waitFor(() => expect(hostPick.get()).toBeNull());
  });

  it('files from different folders attach together', async () => {
    render(<HostFilePicker />);
    const out = ask({ kind: 'files', fromDevice: async () => [] });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Your computer' }));
    await press(/recent\.md/);
    await press(/^Pictures/);
    await press(/a\.png/);
    await press('Attach 2 files');
    await expect(out).resolves.toEqual(['/h/recent.md', '/h/Pictures/a.png']);
  });

  it('pressing outside the menu, or Cancel in the window, chooses nothing', async () => {
    render(<HostFilePicker />);
    const first = ask({ kind: 'files' });
    fireEvent.pointerDown(document.body);
    await expect(first).resolves.toEqual([]);
    const second = ask({ kind: 'files' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Your computer' }));
    await press('Cancel');
    await expect(second).resolves.toEqual([]);
  });

  it('search asks the computer, under the open folder', async () => {
    render(<HostFilePicker />);
    void ask({ kind: 'files' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Your computer' }));
    await press(/^Pictures/);
    await screen.findByText('a.png');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'fou' } });
    await screen.findByText('found.txt');
    expect(api.search).toHaveBeenCalledWith('fou', '/h/Pictures', false);
  });

  it('says why a folder did not open, and Try again asks again', async () => {
    api.list.mockResolvedValueOnce({ ok: false, error: 'permission-denied' });
    render(<HostFilePicker />);
    void ask({ kind: 'files' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Your computer' }));
    await press(/^Pictures/);
    await screen.findByText(/doesn’t let YouCoded open this folder/);
    await press('Try again');
    await screen.findByText('a.png');
  });

  it('draws one screenful of a 1,500-file folder', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    api.list.mockResolvedValueOnce(listing('/h/Pictures', Array.from({ length: 1500 }, (_, i) => file(`/h/Pictures/${i}.png`))));
    render(<HostFilePicker />);
    void ask({ kind: 'files' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Your computer' }));
    await press(/^Pictures/);
    await screen.findByText('0.png');
    expect(screen.getAllByTestId('host-file-row')).toHaveLength(50);
    vi.unstubAllGlobals();
  });
});

describe('choosing a folder', () => {
  it('goes straight to the computer, asks for folders only, and uses the open one', async () => {
    render(<HostFilePicker />);
    const out = ask({ kind: 'folder' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Use folder' })).toHaveProperty('disabled', true);
    await press(/^Pictures/);
    await press('Use “Pictures”');
    await expect(out).resolves.toEqual(['/h/Pictures']);
    expect(api.list).toHaveBeenCalledWith('/h/Pictures', true);
  });
});
