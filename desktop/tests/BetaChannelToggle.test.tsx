// @vitest-environment jsdom
// "Install updates automatically" store (#183): what the switch shows when the host says no, fails,
// or answers out of order.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { useAutoInstall, resetAutoInstallStoreForTests, BetaChannelRow, AutoInstallRow } from '../src/renderer/components/BetaChannelToggle';

function Probe() {
  const [enabled, flip] = useAutoInstall();
  return <button onClick={flip}>{enabled === null ? 'hidden' : enabled ? 'on' : 'off'}</button>;
}

function deferred<T>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('useAutoInstall', () => {
  let update: { getAutoInstall: ReturnType<typeof vi.fn>; setAutoInstall: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    cleanup();
    resetAutoInstallStoreForTests();
    update = { getAutoInstall: vi.fn(), setAutoInstall: vi.fn() };
    (window as unknown as { claude: unknown }).claude = { update };
  });

  it('hides the row on supported:false and asks the host only once per page load', async () => {
    update.getAutoInstall.mockResolvedValue({ supported: false });
    const first = render(<Probe />);
    await waitFor(() => expect(update.getAutoInstall).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(screen.getByRole('button').textContent).toBe('hidden');
    first.unmount();
    render(<Probe />);
    await Promise.resolve();
    expect(update.getAutoInstall).toHaveBeenCalledTimes(1);
  });

  it('puts the switch back when a save is rejected', async () => {
    update.getAutoInstall.mockResolvedValue({ supported: true, enabled: true });
    update.setAutoInstall.mockRejectedValue(new Error('config locked'));
    render(<Probe />);
    await screen.findByText('on');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('on'));
  });

  it('puts the switch back (does not hide it) when a phone gets a reply without supported', async () => {
    update.getAutoInstall.mockResolvedValue({ supported: true, enabled: true });
    update.setAutoInstall.mockResolvedValue({ ok: false, error: 'config locked' });
    render(<Probe />);
    await screen.findByText('on');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(update.setAutoInstall).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('on'));
  });

  it('ignores an older reply that lands after a newer flip', async () => {
    update.getAutoInstall.mockResolvedValue({ supported: true, enabled: true });
    const slow = deferred<unknown>();
    update.setAutoInstall.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ supported: true, enabled: true });
    render(<Probe />);
    await screen.findByText('on');
    fireEvent.click(screen.getByRole('button'));          // → off, reply pending
    await screen.findByText('off');
    fireEvent.click(screen.getByRole('button'));          // → on, answered at once
    await screen.findByText('on');
    slow.resolve({ supported: true, enabled: false });    // the old flip's reply arrives last
    await Promise.resolve(); await Promise.resolve();
    expect(screen.getByRole('button').textContent).toBe('on');
  });
});

// "Get beta builds": shown only where the host has a channel to choose. An iPhone app is updated by Apple alone.
describe('BetaChannelRow', () => {
  let update: { getBetaChannel: ReturnType<typeof vi.fn>; setBetaChannel: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    cleanup();
    update = { getBetaChannel: vi.fn(), setBetaChannel: vi.fn() };
    (window as unknown as { claude: unknown }).claude = { update };
  });

  it('says when the choice could not be saved, and Try again saves it', async () => {
    update.getBetaChannel.mockResolvedValue({ betaChannel: null, effective: false });
    update.setBetaChannel.mockRejectedValueOnce(new Error('config locked')).mockResolvedValueOnce({ betaChannel: true, effective: true });
    render(<BetaChannelRow />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Get beta builds' }));
    expect(await screen.findByText("Couldn't save the beta builds setting")).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Get beta builds' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Get beta builds' }).getAttribute('aria-checked')).toBe('true'));
    expect(screen.queryByText("Couldn't save the beta builds setting")).toBeNull();
  });

  it('says when automatic updates could not be saved', async () => {
    resetAutoInstallStoreForTests();
    (update as any).getAutoInstall = vi.fn().mockResolvedValue({ supported: true, enabled: true });
    (update as any).setAutoInstall = vi.fn().mockResolvedValue({ ok: false, error: 'config locked' });
    render(<AutoInstallRow />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Install updates automatically' }));
    expect(await screen.findByText("Couldn't save the automatic updates setting")).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Install updates automatically' }).getAttribute('aria-checked')).toBe('true');
  });

  it('shows the switch when the host answers with a channel', async () => {
    update.getBetaChannel.mockResolvedValue({ betaChannel: null, effective: true });
    render(<BetaChannelRow />);
    expect(await screen.findByText('Get beta builds')).toBeTruthy();
  });

  it('draws nothing when the host has no channel (the iPhone) or answers without one', async () => {
    update.getBetaChannel.mockResolvedValue({ betaChannel: null, effective: false, unsupported: true });
    const { container, unmount } = render(<BetaChannelRow />);
    await waitFor(() => expect(update.getBetaChannel).toHaveBeenCalled());
    await Promise.resolve(); await Promise.resolve(); // settle: the answer has been applied
    expect(container.textContent).toBe('');
    unmount();
    update.getBetaChannel.mockResolvedValue({ ok: false, error: 'unsupported' });
    const second = render(<BetaChannelRow />);
    await waitFor(() => expect(update.getBetaChannel).toHaveBeenCalledTimes(2));
    await Promise.resolve(); await Promise.resolve();
    expect(second.container.textContent).toBe('');
  });
});
