// @vitest-environment jsdom
// The Connections screen's states: loading, empty, a load that failed, the tools a test finds, sign-in, the
// confirm before Remove, and what a phone is shown.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import ConnectionsSection from '../src/renderer/components/ConnectionsSection';
import { setConnectionMode } from '../src/renderer/platform';
import type { McpCheck, McpConnectionView } from '../src/shared/mcp-types';

const weather: McpConnectionView = { id: 'weather', label: 'Weather', enabled: true, kind: 'web', address: 'https://w.example/mcp', key: 'none', signedIn: false };
const photos: McpConnectionView = { id: 'photos', label: 'Photos', enabled: true, kind: 'program', program: 'npx', args: [], env: [], key: 'none', signedIn: false };
const connected: McpCheck = { state: 'connected', tools: [{ name: 'forecast', description: 'Next week' }] };

function mount(opts: { rows?: McpConnectionView[]; onThisComputer?: boolean; check?: McpCheck; list?: () => Promise<unknown> } = {}) {
  const mcp = {
    list: vi.fn(opts.list ?? (async () => ({ connections: opts.rows ?? [], unreadable: 0, onThisComputer: opts.onThisComputer ?? true }))),
    check: vi.fn(async () => opts.check ?? connected),
    save: vi.fn(async () => ({ id: 'weather' })),
    setEnabled: vi.fn(async () => true), remove: vi.fn(async () => true),
    signIn: vi.fn(async () => true), cancelSignIn: vi.fn(async () => true), signOut: vi.fn(async () => true),
    signInStatus: vi.fn(async () => ({ state: 'waiting' })),
  };
  (window as any).claude = { mcp };
  render(<ConnectionsSection />);
  return mcp;
}
afterEach(() => { cleanup(); delete (window as any).__PLATFORM__; setConnectionMode('local'); });

describe('ConnectionsSection', () => {
  it('shows loading, then an empty state whose button opens the form with the program warning under Advanced', async () => {
    mount();
    expect(screen.getByText(/Loading connections/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }));
    expect(screen.getByText(/The service sees what the assistant sends it/)).toBeTruthy();
    expect(screen.queryByText(/runs a program on your computer/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    expect(screen.getByText(/runs a program on your computer/)).toBeTruthy();
  });

  it('saves a web connection and then lists what it found', async () => {
    let rows: McpConnectionView[] = [];
    const mcp = mount({ list: async () => ({ connections: rows, unreadable: 0, onThisComputer: true }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }));
    fireEvent.change(screen.getByLabelText('Web address'), { target: { value: 'https://w.example/mcp' } });
    rows = [weather];
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('forecast')).toBeTruthy();
    expect(mcp.save).toHaveBeenCalledWith({ id: undefined, label: '', kind: 'web', address: 'https://w.example/mcp', key: '', removeKey: false });
  });

  // Names start with program words ("Docker Hub"); only a website's snippet fills the form from that box.
  it('pasting a name into Name stays a name; pasting a snippet there fills the form', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }));
    const paste = (text: string) => fireEvent.paste(screen.getByLabelText('Name (optional)'), { clipboardData: { getData: () => text } });
    expect(paste('Docker Hub')).toBe(true); // not taken over: the browser pastes it as words
    expect(screen.queryByText(/Filled in from what you pasted/)).toBeNull();
    expect(paste('{"mcpServers":{"files":{"command":"npx","args":["-y","@ex/files"]}}}')).toBe(false);
    expect(screen.getByText(/Filled in from what you pasted/)).toBeTruthy();
  });

  it('offers Try again when the list cannot load', async () => {
    let fail = true;
    mount({ list: async () => { if (fail) throw new Error('disk is busy'); return { connections: [], unreadable: 0, onThisComputer: true }; } });
    expect(await screen.findByText('disk is busy')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No connections yet.')).toBeTruthy();
  });

  it('shows the state and tool count, and asks before removing', async () => {
    const mcp = mount({ rows: [weather] });
    expect(await screen.findByText('Connected · 1 tool · w.example')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText(/Remove Weather\?/)).toBeTruthy();
    expect(mcp.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mcp.remove).toHaveBeenCalledWith('weather'));
  });

  it('shows the error with Try again when a connection fails', async () => {
    const mcp = mount({ rows: [weather], check: { state: 'failed', tools: [], message: "Couldn't connect to w.example." } });
    expect(await screen.findByText("Couldn't connect to w.example.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(mcp.check).toHaveBeenCalledTimes(2));
  });

  it('says what went wrong when a switched-off connection is tested', async () => {
    mount({ rows: [{ ...weather, enabled: false }], check: { state: 'failed', tools: [], message: "Couldn't connect to w.example." } });
    expect(await screen.findByText('Off · w.example')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    expect(await screen.findByText("Couldn't connect to w.example.")).toBeTruthy();
  });

  it('offers Sign in when the service needs it, and can be cancelled', async () => {
    const mcp = mount({ rows: [weather], check: { state: 'needs-sign-in', tools: [] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(mcp.signIn).toHaveBeenCalledWith('weather');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel sign-in' }));
    expect(mcp.cancelSignIn).toHaveBeenCalled();
  });

  it('on a paired browser, a program connection can be seen and not changed, and none can be added', async () => {
    const mcp = mount({ rows: [photos], onThisComputer: false, check: { state: 'unchecked', tools: [] } });
    expect(await screen.findByText('Change this on your computer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    expect(screen.queryByRole('button', { name: /Advanced/ })).toBeNull();
    expect(mcp.save).not.toHaveBeenCalled();
  });

  it('on the Android app itself, only says where to add them', () => {
    (window as any).__PLATFORM__ = 'android';
    const mcp = mount();
    expect(screen.getByText('Add connections on your computer.')).toBeTruthy();
    expect(mcp.list).not.toHaveBeenCalled();
  });
});
