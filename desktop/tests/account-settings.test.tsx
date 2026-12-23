// @vitest-environment jsdom
// Settings -> Account: the real AccountSection inside a real AccountProvider, driven through a mocked window.claude.account.
// The signed-in popup is a view/edit split: a read-only summary, with "Edit account" toggling the editors and danger zone in.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AccountProvider, useAccount } from '../src/renderer/state/account-context';
import { setConnectionMode } from '../src/renderer/platform';
import HandlePrompt from '../src/renderer/components/HandlePrompt';
import AccountSection from '../src/renderer/components/AccountSection';

const ok = <T,>(value: T) => ({ ok: true as const, value });
const apiErr = (status: number, message = 'nope') => ({ ok: false as const, status, message });
const block = (over: Partial<{ id: string; display_name: string; handle: string | null }> = {}) => ({
  id: over.id ?? 'github:9', display_name: over.display_name ?? 'Blocky', handle: over.handle ?? 'blocky', avatar_url: null, created_at: 0,
});

// Flush the provider's mount refresh (signedIn() then user(): a few microtask hops).
const flush = () => act(async () => { for (let i = 0; i < 3; i++) await Promise.resolve(); });

function accountApi(signedIn: boolean, handle: string | null, over: Record<string, any> = {}) {
  return {
    start: vi.fn(), poll: vi.fn(),
    signedIn: vi.fn().mockResolvedValue(signedIn),
    user: vi.fn().mockResolvedValue(signedIn ? { id: 'github:1', login: 'octocat', avatar_url: 'http://avatar', display_name: 'Octo Cat', handle } : null),
    signOut: vi.fn().mockResolvedValue(undefined),
    updateProfile: vi.fn().mockResolvedValue({ ok: true }),
    setHandle: vi.fn().mockResolvedValue({ ok: true }),
    deleteAccount: vi.fn().mockResolvedValue({ ok: true }),
    exportData: vi.fn().mockResolvedValue({ canceled: true }),
    ...over,
  };
}

/** Install the mock, render, flush the mount refresh, and optionally open the popup (and edit mode). */
async function setup(opts: { signedIn?: boolean; handle?: string | null; account?: Record<string, any>; social?: Record<string, any>; popup?: boolean; edit?: boolean } = {}) {
  const claude = {
    account: accountApi(opts.signedIn ?? true, opts.handle === undefined ? 'octo' : opts.handle, opts.account),
    // SignedInBody fetches listBlocks() on mount; empty by default so the blocked-users section renders nothing.
    social: { listBlocks: vi.fn().mockResolvedValue(ok([])), unblock: vi.fn().mockResolvedValue(ok(undefined)), ...opts.social },
  };
  (window as any).claude = claude;
  const utils = render(<AccountProvider pollIntervalMs={10}><AccountSection /></AccountProvider>);
  await flush();
  if (opts.popup !== false) {
    fireEvent.click(utils.getByRole('button', { name: /Account/i }));
    if (opts.edit) fireEvent.click(utils.getByRole('button', { name: 'Edit account' }));
  }
  return { ...utils, claude };
}

const AVATAR = 'img[src="http://avatar"]';
const press = (u: { getByRole: any }, name: string) => fireEvent.click(u.getByRole('button', { name }));

afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).claude; });

describe('the Account row and its popup', () => {
  it('signed out shows a sign-in row; signed in the popup is read-only until Edit account, and Done goes back', async () => {
    const out = await setup({ signedIn: false });
    expect(out.getByText(/Sign in to YouCoded/)).toBeTruthy();
    cleanup();

    const u = await setup();
    expect(u.container.querySelector(AVATAR)).toBeTruthy();
    expect(u.getByText('Octo Cat')).toBeTruthy();
    expect(u.getByText('@octo')).toBeTruthy();
    expect(u.getByText(/\(@octocat\)/)).toBeTruthy();
    expect(u.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    // View mode has no inputs and no danger zone; "Sign out everywhere" is destructive so it lives one level down.
    for (const label of ['Display name', 'Handle']) expect(u.queryByLabelText(label)).toBeNull();
    for (const name of ['Delete account', 'Sign out everywhere']) expect(u.queryByRole('button', { name })).toBeNull();

    press(u, 'Edit account');
    expect((u.getByLabelText('Display name') as HTMLInputElement).value).toBe('Octo Cat');
    expect((u.getByLabelText('Handle') as HTMLInputElement).value).toBe('octo');
    expect(u.getByRole('button', { name: 'Delete account' })).toBeTruthy();
    press(u, 'Done');
    expect(u.queryByLabelText('Display name')).toBeNull();
    expect(u.getByRole('button', { name: 'Edit account' })).toBeTruthy();
  });

  it('a photo that fails to load becomes the person glyph in the row and popup, and comes back when the window regains focus', async () => {
    // WHY: the row must never paint the browser's broken-image glyph; and a browser never re-requests a failed src,
    // so a focus retry stops one network blip from stranding the glyph all session.
    const u = await setup({ popup: false });
    const rowImg = u.container.querySelector(AVATAR) as HTMLImageElement;
    await act(async () => { fireEvent.error(rowImg); });
    expect(u.container.querySelector(AVATAR)).toBeNull();
    expect(u.container.querySelector('svg')).toBeTruthy();

    fireEvent.click(u.getByRole('button', { name: /Account/i }));
    const popupImg = document.body.querySelector(AVATAR) as HTMLImageElement;
    expect(popupImg).toBeTruthy();
    await act(async () => { fireEvent.error(popupImg); });
    expect(document.body.querySelector(AVATAR)).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(u.container.querySelector(AVATAR)).toBeTruthy();
  });

  it('a failed photo is retried on a timer twice, then stops (no loop while offline)', async () => {
    vi.useFakeTimers();
    (window as any).claude = { account: accountApi(true, 'octo'), social: { listBlocks: vi.fn().mockResolvedValue(ok([])) } };
    const u = render(<AccountProvider pollIntervalMs={10}><AccountSection /></AccountProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const fail = async () => {
      const img = u.container.querySelector(AVATAR) as HTMLImageElement;
      expect(img).toBeTruthy();
      await act(async () => { fireEvent.error(img); });
      expect(u.container.querySelector(AVATAR)).toBeNull();
    };
    for (const wait of [5000, 10_000]) {
      await fail();
      await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
    }
    await fail();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(u.container.querySelector(AVATAR)).toBeNull();
  });
});

describe('a sign-in that fails', () => {
  it('says so under the button, with the server\'s own reason', async () => {
    const u = await setup({ signedIn: false, account: { start: vi.fn().mockResolvedValue(apiErr(0, 'offline')) } });
    fireEvent.click(u.getByRole('button', { name: /Sign in to YouCoded/ }));
    await flush();
    expect(u.getByRole('alert').textContent).toContain('offline.');
    expect(u.getByRole('alert').textContent).toContain('Try again.');
  });
});

// A browser or paired phone may only SEE who is signed in; every change is refused there.
describe('from a browser or paired phone', () => {
  const refused = (ch: string) => vi.fn().mockRejectedValue(new Error(`remote-unsupported: ${ch}`));
  beforeEach(() => setConnectionMode('remote'));
  afterEach(() => setConnectionMode('local'));

  it('shows who is signed in read-only, says where to change it, and asks for nothing that would be refused', async () => {
    const listBlocks = vi.fn().mockResolvedValue(ok([]));
    const u = await setup({ account: { refresh: refused('account:refresh') }, social: { listBlocks } });
    await flush();
    expect(u.getByText('Octo Cat')).toBeTruthy();
    expect(u.getByText(/on the computer/)).toBeTruthy();
    for (const name of ['Edit account', 'Sign out', 'Download my data']) expect(u.queryByRole('button', { name })).toBeNull();
    expect(listBlocks).not.toHaveBeenCalled();
    // A focus refresh there would only raise a "not available" notice.
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect((u.claude.account as any).refresh).not.toHaveBeenCalled();
  });

  it('signed out offers no sign-in button', async () => {
    const u = await setup({ signedIn: false });
    expect(u.getByText(/on the computer/)).toBeTruthy();
    expect(u.queryByRole('button', { name: /Sign in to YouCoded/ })).toBeNull();
  });

  it('does not ask for a handle it could not save', async () => {
    (window as any).claude = { account: accountApi(true, null) };
    const u = render(<AccountProvider pollIntervalMs={10}><HandlePrompt /></AccountProvider>);
    await flush();
    expect(u.queryByText('Pick a handle')).toBeNull();
  });

  it('a refused sign-in reads as a sentence, not an internal code', async () => {
    (window as any).claude = { account: accountApi(false, null, { start: refused('account:start') }) };
    let ctx!: ReturnType<typeof useAccount>;
    const Probe = () => { ctx = useAccount(); return null; };
    render(<AccountProvider pollIntervalMs={10}><Probe /></AccountProvider>);
    await act(async () => { await ctx.startSignIn(); });
    expect(ctx.signInError).toMatch(/computer/);
    expect(ctx.signInError).not.toContain('remote-unsupported');
  });
});

describe('editing the account', () => {
  it('changing an existing handle needs the confirm step; cancelling does not save; a first handle saves directly', async () => {
    const u = await setup({ edit: true });
    const save = (value: string) => { fireEvent.change(u.getByLabelText('Handle'), { target: { value } }); press(u, 'Save handle'); };
    save('newname');
    // Save opened the consequences warning instead of committing.
    expect(u.claude.account.setHandle).not.toHaveBeenCalled();
    expect(u.getByText(/frees @octo/)).toBeTruthy();
    press(u, 'Cancel handle change');
    await flush();
    expect(u.claude.account.setHandle).not.toHaveBeenCalled();
    expect(u.queryByText(/frees @octo/)).toBeNull();
    save('newname');
    press(u, 'Confirm change');
    await flush();
    expect(u.claude.account.setHandle).toHaveBeenCalledWith('newname');
    cleanup();

    // Nothing to lose with no existing handle.
    const first = await setup({ handle: null, edit: true });
    fireEvent.change(first.getByLabelText('Handle'), { target: { value: 'fresh' } });
    press(first, 'Save handle');
    await flush();
    expect(first.claude.account.setHandle).toHaveBeenCalledWith('fresh');
  });

  it('delete needs the confirmation word typed before its button enables', async () => {
    const u = await setup({ edit: true });
    press(u, 'Delete account');
    const confirmBtn = u.getByRole('button', { name: 'Delete my account' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);   // WHY the class-free check: disabled is the behaviour
    fireEvent.change(u.getByLabelText('Type delete to confirm'), { target: { value: 'anything' } });
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.change(u.getByLabelText('Type delete to confirm'), { target: { value: 'delete' } });
    expect(confirmBtn.disabled).toBe(false);
  });

  it('sign out everywhere asks first, Cancel backs out, confirming ends every sign-in then this one, and an unreachable server changes nothing', async () => {
    const signOutAll = vi.fn().mockResolvedValue({ ok: true });
    const u = await setup({ edit: true, account: { signOutAll } });
    expect(u.queryByText(/this one too/)).toBeNull();
    press(u, 'Sign out everywhere');
    expect(u.getByText(/every device/)).toBeTruthy();
    expect(u.queryByRole('button', { name: 'Delete account' })).toBeNull();   // only the open confirm shows
    expect(signOutAll).not.toHaveBeenCalled();
    press(u, 'Cancel');
    expect(u.getByRole('button', { name: 'Delete account' })).toBeTruthy();

    press(u, 'Sign out everywhere');
    fireEvent.click(u.getAllByRole('button', { name: 'Sign out everywhere' })[0]);
    await waitFor(() => expect(signOutAll).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(u.claude.account.signOut).toHaveBeenCalled());
    cleanup();

    const down = vi.fn().mockResolvedValue({ ok: false, status: 0 });
    const d = await setup({ edit: true, account: { signOutAll: down } });
    press(d, 'Sign out everywhere');
    fireEvent.click(d.getAllByRole('button', { name: 'Sign out everywhere' })[0]);
    await waitFor(() => expect(d.getByText(/nothing changed/)).toBeTruthy());
    expect(d.claude.account.signOut).not.toHaveBeenCalled();
  });
});

describe('blocked users and data export', () => {
  const oneBlock = () => ok([block()]);

  it('lists each block with an @handle, renders nothing when empty, and a failed read says why with a Try again that re-asks', async () => {
    const listBlocks = vi.fn().mockResolvedValueOnce(apiErr(503, 'the server is busy')).mockResolvedValue(oneBlock());
    const u = await setup({ social: { listBlocks } });
    // WHY a failure is shown: hiding the section made someone who HAD blocked people look like they had blocked no one.
    await waitFor(() => expect(u.getByText(/the server is busy/)).toBeTruthy());
    press(u, 'Try again');
    await waitFor(() => expect(u.getByText('Blocky')).toBeTruthy());
    expect(u.getByText('@blocky')).toBeTruthy();
    expect(u.getByRole('button', { name: 'Unblock' })).toBeTruthy();
    expect(u.queryByText(/the server is busy/)).toBeNull();
    cleanup();

    const empty = await setup();
    await flush();
    expect(empty.queryByText('Blocked users')).toBeNull();
    expect(empty.queryByRole('button', { name: 'Unblock' })).toBeNull();
  });

  it('Unblock calls unblock(id) then refetches and drops the section; a failed unblock shows the reason and keeps the row', async () => {
    const listBlocks = vi.fn().mockResolvedValueOnce(oneBlock()).mockResolvedValueOnce(ok([]));
    const unblock = vi.fn().mockResolvedValue(ok(undefined));
    const u = await setup({ social: { listBlocks, unblock } });
    fireEvent.click(await waitFor(() => u.getByRole('button', { name: 'Unblock' })));
    await waitFor(() => expect(unblock).toHaveBeenCalledWith('github:9'));
    await waitFor(() => expect(listBlocks).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(u.queryByText('Blocked users')).toBeNull());
    cleanup();

    const bad = await setup({ social: { listBlocks: vi.fn().mockResolvedValue(oneBlock()), unblock: vi.fn().mockResolvedValue(apiErr(500, 'server exploded')) } });
    fireEvent.click(await waitFor(() => bad.getByRole('button', { name: 'Unblock' })));
    await waitFor(() => expect(bad.getByText('server exploded')).toBeTruthy());
    expect(bad.getByText('Blocky')).toBeTruthy();
  });

  it.each([
    ['saved', { path: 'C:/Users/me/youcoded-export.json' }, /youcoded-export\.json/, false],
    ['refused by the server', { ok: false, status: 400, error: 'export requires Android 10+' }, /export requires Android 10\+/, false],
    ['canceled', { canceled: true }, null, true],
  ])('Download my data when %s tells the person the right thing', async (_n, reply, shown, quiet) => {
    const exportData = vi.fn().mockResolvedValue(reply);
    const u = await setup({ account: { exportData } });
    press(u, 'Download my data');
    if (shown) await waitFor(() => expect(u.getByText(shown)).toBeTruthy());
    else await flush();
    expect(exportData).toHaveBeenCalledTimes(1);
    if (quiet) {
      // A canceled export is neither a success nor an error.
      expect(u.queryByText(/Saved to|could not export/i)).toBeNull();
      expect(u.container.querySelector('.text-red-500')).toBeNull();
    }
    if (!quiet && reply && 'path' in reply) expect(u.queryByText(/export requires/)).toBeNull();
  });
});
