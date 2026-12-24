// @vitest-environment jsdom
// The phone's Connect to Desktop screen when connecting goes wrong, and around its saved computers: a plain
// sentence rather than a code, a way to fix a wrong password, a question before forgetting a computer, and
// the computer's own name after a reconnect.
import { describe, it, expect, afterEach, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import ConnectToDesktopButton from '../src/renderer/components/ConnectToDesktop';

const connectToHost = vi.fn(async (..._a: unknown[]) => {});
vi.mock('../src/renderer/remote-shim', () => ({ connectToHost: (...a: unknown[]) => connectToHost(...a), disconnectFromHost: async () => {} }));
let mode = 'local';
vi.mock('../src/renderer/platform', async (orig) => ({ ...(await orig<object>()), isRemoteMode: () => mode === 'remote', onConnectionModeChange: () => () => {} }));

const store: Record<string, string> = {};
beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
  } });
});

const saved = [{ name: 'Home PC', host: '100.64.0.71', port: 9900, password: 'wrong' }];
const removePairedDevice = vi.fn(async () => {});

const savePairedDevice = vi.fn(async (_device: unknown) => {});
function open(devices = saved) {
  (window as any).claude = { android: { getPairedDevices: async () => ({ devices }), savePairedDevice, removePairedDevice } };
  render(<ConnectToDesktopButton />);
  fireEvent.click(screen.getByText('Connect to Desktop'));
}
const tapSaved = async () => { fireEvent.click(await screen.findByText('100.64.0.71:9900')); };
const signInError = (message: string, signInFailure: object) => Object.assign(new Error(message), { signInFailure });

afterEach(() => { cleanup(); connectToHost.mockReset(); removePairedDevice.mockClear(); savePairedDevice.mockClear(); mode = 'local'; delete (window as any).claude; });

describe('Connect to Desktop when connecting fails', () => {
  it('a wrong password is said in words, and the saved computer opens for editing with the password box ready', async () => {
    connectToHost.mockRejectedValue(signInError('invalid-credentials', { kind: 'refused', reason: 'invalid-credentials' }));
    open();
    await tapSaved();
    await screen.findByText('Wrong password.');
    expect(screen.queryByText(/invalid-credentials/)).toBeNull();
    expect(screen.queryByText('Try again')).toBeNull();
    expect((screen.getByLabelText('Device name') as HTMLInputElement).value).toBe('Home PC');
    expect((screen.getByLabelText('Computer’s address') as HTMLInputElement).value).toBe('100.64.0.71');
    // The focus comes from an effect, which can land after the words do on a busy machine.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Remote access password')));
  });

  it('a computer that does not answer gets the sentence that says what to check', async () => {
    connectToHost.mockRejectedValue(signInError('Connection timed out', { kind: 'unreachable' }));
    open();
    await tapSaved();
    await screen.findByText(/please ensure YouCoded is open and Tailscale is enabled/);
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('will not save a computer without a password', async () => {
    open([]);
    fireEvent.click(await screen.findByText('Enter manually'));
    fireEvent.change(screen.getByLabelText('Computer’s address'), { target: { value: '100.64.0.9' } });
    const save = screen.getByText('Save & Connect').closest('button') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Remote access password'), { target: { value: 'pw' } });
    expect(save.disabled).toBe(false);
  });
});

describe('Connect to Desktop typed addresses', () => {
  const enter = async (text: string) => {
    open([]);
    fireEvent.click(await screen.findByText('Enter manually'));
    const host = screen.getByLabelText('Computer’s address') as HTMLInputElement;
    fireEvent.change(host, { target: { value: text } });
    fireEvent.change(screen.getByLabelText('Remote access password'), { target: { value: 'pw' } });
    return host;
  };

  // The computer shows and copies `http://ip:port`; that whole text must work when pasted here.
  it.each([
    ['http://100.64.0.9:9901', '100.64.0.9', 9901],
    ['100.64.0.9:9901', '100.64.0.9', 9901],
    ['  https://pc.tail1.ts.net/ ', 'pc.tail1.ts.net', 9900],
    ['fd7a:115c:a1e0::5', 'fd7a:115c:a1e0::5', 9900],
    ['[fd7a:115c:a1e0::5]:9901', '[fd7a:115c:a1e0::5]', 9901],
  ])('saves %s as its host and port', async (text, host, port) => {
    await enter(text);
    fireEvent.click(screen.getByText('Save & Connect'));
    await waitFor(() => expect(savePairedDevice).toHaveBeenCalledWith(expect.objectContaining({ host, port })));
  });

  it('splits a pasted address into the two boxes on leaving the host box', async () => {
    const host = await enter('http://100.64.0.9:9901');
    fireEvent.blur(host);
    expect(host.value).toBe('100.64.0.9');
    expect((screen.getByLabelText('Port') as HTMLInputElement).value).toBe('9901');
  });
});

describe('Connect to Desktop saved computers', () => {
  it('asks before forgetting a computer', async () => {
    open();
    fireEvent.click(await screen.findByText('Remove'));
    expect(removePairedDevice).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove computer' }));
    await waitFor(() => expect(removePairedDevice).toHaveBeenCalledWith('100.64.0.71', 9900));
  });

  it('names the computer it is connected to after a reconnect or restart', async () => {
    mode = 'remote';
    store['youcoded-last-computer'] = JSON.stringify({ host: '100.64.0.71', port: 9900 });
    open();
    await screen.findByText('Connected to Home PC');
  });
});
