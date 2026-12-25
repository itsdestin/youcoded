// @vitest-environment jsdom
// A screen whose code loads apart from the startup code (components/deferred-screen.tsx): nothing is loaded or drawn
// until it may load, then it stays; a failed load is tried again the next time it may load.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { deferredScreen } from '../src/renderer/components/deferred-screen';

function Settings({ title }: { title: string }) { return <div>{title}</div>; }

describe('a deferred screen', () => {
  it('loads nothing while closed and not yet allowed, then draws once allowed and stays drawn', async () => {
    const load = vi.fn(async () => Settings);
    const Deferred = deferredScreen(load);
    const { rerender } = render(<Deferred load={false} title="Settings" />);
    expect(load).not.toHaveBeenCalled();
    expect(screen.queryByText('Settings')).toBeNull();
    rerender(<Deferred load title="Settings" />);
    await screen.findByText('Settings');
    rerender(<Deferred load={false} title="Settings, again" />);
    expect(screen.getByText('Settings, again')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('tries a failed load again the next time it may load, instead of remembering the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn<() => Promise<typeof Settings>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(Settings);
    const Deferred = deferredScreen(load);
    const { rerender } = render(<Deferred load title="Settings" />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    rerender(<Deferred load={false} title="Settings" />);
    rerender(<Deferred load title="Settings" />);
    await screen.findByText('Settings');
    expect(load).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('preload fetches the code ahead, so the first open draws without waiting for it', async () => {
    const load = vi.fn(async () => Settings);
    const Deferred = deferredScreen(load);
    await act(async () => { Deferred.preload(); });
    render(<Deferred load title="Settings" />);
    expect(screen.getByText('Settings')).toBeTruthy();   // already there on the first render
    expect(load).toHaveBeenCalledTimes(1);
  });
});

// iPhone lifecycle fix (webkit-code W2): a crash inside a screen, or a screen whose code will not load, is contained to that screen.
describe('a deferred screen that crashes or fails to load', () => {
  function Boom(): never { throw new Error('boom'); }

  it('a crash shows a notice with Try again and Close for that screen, and Close leaves the screen', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Deferred = deferredScreen(async () => Boom as unknown as typeof Settings);
    const close = vi.fn();
    render(<div>app<Deferred load wanted crashName="Settings" crashClose={close} title="x" /></div>);
    await screen.findByText('Settings stopped working');
    expect(screen.getByText('app')).toBeTruthy();   // the rest of the app is still there
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalled();
    err.mockRestore();
  });

  it('a failed load while the person wants the screen shows Try again, which loads it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn<() => Promise<typeof Settings>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(Settings);
    const Deferred = deferredScreen(load);
    render(<Deferred load wanted crashName="Marketplace" title="Loaded" />);
    await screen.findByText('Marketplace didn’t load');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Loaded');
    warn.mockRestore();
  });

  // A browser remembers a failed import(), so after a computer update only a reload can get the screen.
  it('Try again reloads the page when the screen\'s code itself would not load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reload = vi.fn();
    vi.stubGlobal('location', { protocol: 'http:', href: 'http://desk:9900/', reload });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const load = vi.fn<() => Promise<typeof Settings>>().mockRejectedValue(new TypeError('Failed to fetch dynamically imported module: /assets/x.js'));
    const Deferred = deferredScreen(load);
    render(<Deferred load wanted crashName="Games" title="x" />);
    await screen.findByText('Games didn’t load');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  it('Try again does not reload while the computer cannot be reached', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reload = vi.fn();
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('location', { protocol: 'http:', href: 'http://desk:9900/', reload });
    vi.stubGlobal('fetch', fetch);
    const Deferred = deferredScreen<{ title: string }>(async () => { throw new TypeError('Failed to fetch dynamically imported module: /assets/x.js'); });
    render(<Deferred load wanted crashName="Games" title="x" />);
    await screen.findByText('Games didn’t load');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  // A pre-loaded, never-opened screen must not cover the app with its crash notice.
  it('a crash in a screen that is mounted but closed draws nothing, and opening it tries again', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let crash = true;
    function Flaky({ title }: { title: string }) { if (crash) throw new Error('boom'); return <span>{title}</span>; }
    const Deferred = deferredScreen(async () => Flaky);
    const { container, rerender } = render(<Deferred load wanted={false} crashName="Settings" title="Opened" />);
    await waitFor(() => expect(err).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    crash = false;
    rerender(<Deferred load wanted crashName="Settings" title="Opened" />);
    await screen.findByText('Opened');
    err.mockRestore();
  });

  it('a failed background load (not wanted) stays quiet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const Deferred = deferredScreen<{ title: string }>(async () => { throw new Error('offline'); });
    const { container } = render(<Deferred load wanted={false} crashName="Marketplace" title="x" />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    warn.mockRestore();
  });
});
