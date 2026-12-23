// @vitest-environment jsdom
// Settings → Remote access: the password is typed twice (with show/hide), and removing a device says so,
// or says it could not. Also the eye on the phone app's "Connect to Desktop" password box.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import RemoteAccessSettings from '../src/renderer/components/RemoteAccessSettings';
import ConnectToDesktopButton from '../src/renderer/components/ConnectToDesktop';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

let notices: string[] = [];
const onNotice = (e: Event) => notices.push((e as CustomEvent).detail.message);
beforeEach(() => {
  notices = [];
  window.addEventListener(APP_NOTICE_EVENT, onNotice);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { window.removeEventListener(APP_NOTICE_EVENT, onNotice); cleanup(); vi.restoreAllMocks(); delete (window as any).claude; });

const phone = { id: 'phone', name: 'My phone', online: true, createdAt: 0, lastSeenAt: 0 };
const tablet = { id: 'tablet', name: 'My tablet', online: false, createdAt: 0, lastSeenAt: 0 };

async function mount(over: { setPassword?: any; unpair?: any; list?: any } = {}) {
  const setPassword = over.setPassword ?? vi.fn(async () => true);
  const unpair = over.unpair ?? vi.fn(async () => true);
  const list = over.list ?? vi.fn(async () => [phone, tablet]);
  (window as any).claude = {
    remote: {
      getConfig: async () => ({ enabled: true, port: 9900, hasPassword: false, keepAwakeHours: 0, clientCount: 2 }),
      detectTailscale: async () => ({ installed: true, connected: true, state: 'running', ip: '100.64.0.70', hostname: 'home-laptop', url: 'http://home-laptop:9900' }),
      getStatus: async () => ({ state: 'listening', port: 9900 }),
      devices: { list, unpair },
      setPassword,
    },
  };
  render(<RemoteAccessSettings open onReportIssue={() => {}} />);
  await screen.findByText(/^Connected ·/, undefined, { timeout: 2000 });
  fireEvent.click(screen.getByRole('button', { name: /Remote access/ }));
  return { setPassword, unpair, list };
}

const first = () => screen.getByLabelText('Remote access password') as HTMLInputElement;
const second = () => screen.getByLabelText('Confirm remote access password') as HTMLInputElement;
const type = (el: HTMLElement, value: string) => act(async () => { fireEvent.change(el, { target: { value } }); });
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });
const setButton = () => screen.getByRole('button', { name: 'Set' }) as HTMLButtonElement;
const mismatch = () => screen.queryByText("Passwords don't match.");

describe('setting the remote access password', () => {
  it('waits for a matching second entry, then saves it once and empties both boxes', async () => {
    const { setPassword } = await mount();
    await type(first(), 'correct-horse-9');
    expect(setButton().disabled).toBe(true);
    await type(second(), 'correct-horse-9');
    expect(setButton().disabled).toBe(false);
    await click(setButton());
    expect(setPassword.mock.calls).toEqual([['correct-horse-9']]);
    expect(first().value).toBe('');
    expect(second().value).toBe('');
  });

  it('says nothing while the second entry is still a correct start, and names a difference at once', async () => {
    const { setPassword } = await mount();
    await type(first(), 'correct-horse-9');
    await type(second(), 'correct');
    expect(mismatch()).toBeNull();
    await type(second(), 'corrxct');
    expect(mismatch()).not.toBeNull();
    expect(setButton().disabled).toBe(true);
    await act(async () => { fireEvent.keyDown(second(), { key: 'Enter' }); });
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('a second entry left short is a mismatch once you leave the box or press Enter', async () => {
    const { setPassword } = await mount();
    await type(first(), 'correct-horse-9');
    await type(second(), 'correct');
    await act(async () => { fireEvent.blur(second()); });
    expect(mismatch()).not.toBeNull();
    await type(second(), 'correct-h');
    expect(mismatch()).toBeNull();
    await act(async () => { fireEvent.keyDown(second(), { key: 'Enter' }); });
    expect(mismatch()).not.toBeNull();
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('Enter in the first box moves to the second instead of saving', async () => {
    const { setPassword } = await mount();
    await type(first(), 'correct-horse-9');
    await act(async () => { fireEvent.keyDown(first(), { key: 'Enter' }); });
    expect(document.activeElement).toBe(second());
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('one eye shows and hides both boxes', async () => {
    await mount();
    expect([first().type, second().type]).toEqual(['password', 'password']);
    await click(screen.getByRole('button', { name: 'Show password' }));
    expect([first().type, second().type]).toEqual(['text', 'text']);
    await click(screen.getByRole('button', { name: 'Hide password' }));
    expect([first().type, second().type]).toEqual(['password', 'password']);
  });

  it('a matching password that is too short is refused with the length rule', async () => {
    const { setPassword } = await mount();
    await type(first(), 'short');
    await type(second(), 'short');
    await click(setButton());
    expect(screen.getByText('Use at least 8 characters.')).not.toBeNull();
    expect(setPassword).not.toHaveBeenCalled();
    // Gone as soon as either box is edited, so it never sits beside a mismatch about newer text.
    await type(first(), 'short-but-longer');
    expect(screen.queryByText('Use at least 8 characters.')).toBeNull();
  });

  it('the panel help names the two boxes and the Unpair button', async () => {
    await mount();
    await click(screen.getByRole('button', { name: 'What is this?' }));
    const text = document.body.textContent ?? '';
    expect(text).toContain('into both password boxes');
    expect(text).toContain('Use the Unpair button next to a device under "Devices"');
  });

  it('a failed save is an error box whose Try again saves; editing clears it', async () => {
    const setPassword = vi.fn().mockRejectedValueOnce(new Error('keychain locked')).mockResolvedValue(true);
    await mount({ setPassword });
    await type(first(), 'correct-horse-9');
    await type(second(), 'correct-horse-9');
    await click(setButton());
    expect(screen.getByRole('alert').textContent).toContain("Couldn't set the password.");
    expect(second().value).toBe('correct-horse-9');
    await click(screen.getByRole('button', { name: 'Try again' }));
    expect(setPassword).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(first().value).toBe('');
  });

  it('editing a box after a failed save drops the error, so Try again can never save an unconfirmed one', async () => {
    await mount({ setPassword: vi.fn().mockRejectedValue(new Error('keychain locked')) });
    await type(first(), 'correct-horse-9');
    await type(second(), 'correct-horse-9');
    await click(setButton());
    await type(first(), 'correct-horse-10');
    expect(screen.queryByText("Couldn't set the password.")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('removing a paired device', () => {
  const unpairTablet = async () => {
    await click(screen.getByRole('button', { name: 'Unpair My tablet' }));
    await click(screen.getByRole('button', { name: 'Confirm unpair' }));
  };

  it('says "Device removed" once the computer confirms it', async () => {
    await mount();
    await unpairTablet();
    expect(screen.queryByText('My tablet')).toBeNull();
    expect(notices).toEqual(['Device removed']);
  });

  it.each([
    ['refuses', vi.fn(async () => false)],
    ['throws', vi.fn(async () => { throw new Error('disk full'); })],
  ])('never claims it when the computer %s: keeps the row and offers Try again', async (_how, unpair) => {
    await mount({ unpair });
    await unpairTablet();
    expect(notices).toEqual([]);
    expect(screen.getByText('My tablet')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toContain("Couldn't unpair that device.");
    await click(screen.getByRole('button', { name: 'Try again' }));
    expect(unpair).toHaveBeenCalledTimes(2);
  });

  it('a refusal for a device that is already gone just drops the row', async () => {
    const list = vi.fn().mockResolvedValueOnce([phone, tablet]).mockResolvedValue([phone]);
    await mount({ unpair: vi.fn(async () => false), list });
    await unpairTablet();
    expect(screen.queryByText('My tablet')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(notices).toEqual([]);
  });
});

describe('Connect to Desktop password', () => {
  it('can be shown and hidden, and is saved exactly as typed', async () => {
    const savePairedDevice = vi.fn(async () => { throw new Error('stop here'); });
    (window as any).claude = { android: { getPairedDevices: async () => [], tailscaleStatus: async () => ({ on: true }), savePairedDevice } };
    render(<ConnectToDesktopButton />);
    await click(screen.getByRole('button', { name: /Connect to Desktop/ }));
    await click(screen.getByRole('button', { name: 'Enter manually' }));
    await type(screen.getByLabelText('Computer’s address'), '100.1.2.3');
    const box = () => screen.getByLabelText('Remote access password') as HTMLInputElement;
    await type(box(), 'Correct Horse ');
    expect(box().type).toBe('password');
    await click(screen.getByRole('button', { name: 'Show password' }));
    expect(box().type).toBe('text');
    await click(screen.getByRole('button', { name: 'Save & Connect' }));
    expect(savePairedDevice).toHaveBeenCalledWith(expect.objectContaining({ password: 'Correct Horse ' }));
    await click(screen.getByRole('button', { name: 'Cancel' }));
    await click(screen.getByRole('button', { name: 'Enter manually' }));
    expect(box().type).toBe('password');
  });
});
