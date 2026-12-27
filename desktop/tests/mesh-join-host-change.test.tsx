// @vitest-environment jsdom
// Work begun for one computer never lands on another: the connection changes while a resume or a new chat is still being answered.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { mountAgyApp } from './helpers/mount-agy-app';
import { setConnectionMode } from '../src/renderer/platform';

vi.mock('@xterm/xterm', () => ({ Terminal: class { loadAddon() {} open() {} write() {} writeln() {} onData() { return { dispose() {} }; } onResize() { return { dispose() {} }; } onScroll() { return { dispose() {} }; } attachCustomKeyEventHandler() {} dispose() {} focus() {} blur() {} refresh() {} scrollToBottom() {} clear() {} reset() {} registerLinkProvider() { return { dispose() {} }; } options = {}; rows = 24; cols = 80; buffer = { active: { length: 0, viewportY: 0, baseY: 0, getLine: () => undefined } }; unicode = { activeVersion: '' }; parser = { registerOscHandler: () => ({ dispose() {} }) }; } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return undefined; } dispose() {} activate() {} } }));
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class { dispose() {} activate() {} } }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { dispose() {} activate() {} onContextLoss() {} } }));

afterEach(() => { cleanup(); setConnectionMode('local'); });

const resume = () => window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'old-conversation', projectSlug: 'old', projectPath: '/tmp/old', provider: 'claude' } }));
/** Replace parts of the fake backend before the app reads them. */
function mount(over: (claude: any) => Record<string, Record<string, unknown>>) {
  return mountAgyApp({ sessions: [], beforeRender: () => {
    const claude = (window as any).claude;
    for (const [name, parts] of Object.entries(over(claude))) {
      const real = claude[name];
      claude[name] = new Proxy(real, { get: (t, k: string) => (k in parts ? parts[k] : Reflect.get(t, k)) });
    }
  } });
}

describe('the computer changes while an answer is on its way', () => {
  it('a late lease answer creates no chat', async () => {
    let answer!: (v: unknown) => void;
    const query = vi.fn(() => new Promise((r) => { answer = r; }));
    const create = vi.fn();
    await mount(() => ({ session: { create }, syncSpaces: { leaseQuery: query } }));
    act(() => { setConnectionMode('remote'); resume(); });
    await waitFor(() => expect(query).toHaveBeenCalledOnce());
    act(() => { setConnectionMode('local'); });
    await act(async () => { answer({ held: false }); });
    expect(create).not.toHaveBeenCalled();
  });

  it('accepting an old take-over question starts no handoff', async () => {
    const begin = vi.fn(); const create = vi.fn();
    await mount((c) => ({
      session: { create, handoff: new Proxy(c.session.handoff, { get: (t, k) => (k === 'begin' ? begin : Reflect.get(t, k)) }) },
      syncSpaces: { leaseQuery: async () => ({ held: true, self: false, device: 'old computer' }) },
    }));
    act(() => { setConnectionMode('remote'); resume(); });
    await screen.findByRole('button', { name: 'Take over' });
    act(() => { setConnectionMode('local'); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take over' })); });
    expect(begin).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('the new chat stops saying it is starting', async () => {
    let reply!: (v: unknown) => void;
    const create = vi.fn(() => new Promise((r) => { reply = r; }));
    await mount(() => ({ session: { create } }));
    fireEvent.click(await screen.findByRole('button', { name: /^New session$/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^(Create|Start) session$/ }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    await screen.findByText('Starting your session…');
    act(() => { setConnectionMode('remote'); });
    await act(async () => { reply({ id: 'old-new-chat', name: 'Old chat', cwd: '/tmp/old', provider: 'claude', model: 'sonnet' }); });
    await waitFor(() => expect(screen.queryByText('Starting your session…')).toBeNull());
  });
});
