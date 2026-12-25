// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import AboutPopup from '../src/renderer/components/AboutPopup';
import { noteAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { agyNoticeWords } from '../src/shared/agy-notice';

// The one-line header must not lose version/build: the version lives in the body's last card.
afterEach(cleanup);

// WHY: desktop and Android share this popup; exercise the actual click handlers
// for both so neither platform falls back to the GitHub reading experience.
it.each(['desktop', 'android'] as const)('opens the website policies on %s', (platformForTest) => {
  const openExternal = vi.fn().mockResolvedValue(undefined);
  (window as any).claude = {
    analytics: { getOptIn: vi.fn().mockResolvedValue(false) },
    shell: { openExternal },
  };
  render(<AboutPopup open onClose={() => {}} platform={platformForTest} version="1.3.1" />);
  fireEvent.click(screen.getByRole('button', { name: 'Privacy policy' }));
  fireEvent.click(screen.getByRole('button', { name: 'Terms of service' }));
  expect(openExternal.mock.calls).toEqual([
    ['https://youcoded.ai/privacy.html'],
    ['https://youcoded.ai/terms.html'],
  ]);
});
it('shows the version in the body\'s last card, not under the About title', () => {
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(false) } };
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" build="87" />);
  const dialog = screen.getByRole('dialog', { name: 'About' });
  const header = dialog.querySelector('.dialog-header')!;
  const body = dialog.querySelector('.dialog-scroll')!;
  expect(header.textContent).toBe('About');
  expect(body.textContent).toContain('1.3.1');
  expect(body.textContent!.indexOf('1.3.1')).toBeGreaterThan(body.textContent!.indexOf('Licenses'));
});

it('says so, with Try again, when saving the usage stats setting fails, and the switch goes back', async () => {
  const setOptIn = vi.fn().mockRejectedValueOnce(new Error('settings file locked')).mockResolvedValue(undefined);
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(true), setOptIn } };
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
  const toggle = await screen.findByRole('switch', { name: 'Share anonymous usage stats' });
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(toggle);
  expect(await screen.findByText("Couldn't save the usage stats setting")).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Share anonymous usage stats' })).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByText(/Couldn't save/)).toBeNull());
  expect(setOptIn).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('switch', { name: 'Share anonymous usage stats' })).toHaveAttribute('aria-checked', 'false');
});

// Review item 3: two quick clicks that both fail must leave the switch at what is really saved.
it('after two quick clicks that both fail, the switch shows the saved value, not the opposite of the last click', async () => {
  const setOptIn = vi.fn().mockRejectedValue(new Error('locked'));
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(true), setOptIn } };
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
  const name = 'Share anonymous usage stats';
  fireEvent.click(await screen.findByRole('switch', { name }));
  fireEvent.click(screen.getByRole('switch', { name }));
  expect(await screen.findByText("Couldn't save the usage stats setting")).toBeInTheDocument();
  expect(screen.getByRole('switch', { name })).toHaveAttribute('aria-checked', 'true');
});

it('says so with Try again when the usage stats setting cannot be read, and the switch appears once it can', async () => {
  const getOptIn = vi.fn().mockRejectedValueOnce(new Error('no answer')).mockResolvedValue(true);
  (window as any).claude = { analytics: { getOptIn, setOptIn: vi.fn() } };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
  expect(await screen.findByText("Couldn't load the usage stats setting.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('switch', { name: 'Share anonymous usage stats' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByText(/Couldn't load/)).toBeNull();
});
it('shows no read notice when the setting reads fine', async () => {
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(false) } };
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
  await screen.findByRole('switch', { name: 'Share anonymous usage stats' });
  expect(screen.queryByText(/Couldn't/)).toBeNull();
});

// Over remote, analytics:get-opt-in is not allowed: the row stays hidden with no failure box.
it('shows no failure box when the setting read is "unsupported here" (remote), and the row stays hidden', async () => {
  const unsupported = Object.assign(new Error('remote-unsupported: analytics:get-opt-in'), { code: 'REMOTE_UNSUPPORTED' });
  const getOptIn = vi.fn().mockRejectedValue(unsupported);
  (window as any).claude = { analytics: { getOptIn } };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
  await waitFor(() => expect(getOptIn).toHaveBeenCalled());
  await Promise.resolve(); await Promise.resolve();
  expect(screen.queryByText(/Couldn't load/)).toBeNull();
  expect(screen.queryByRole('switch', { name: 'Share anonymous usage stats' })).toBeNull();
});

describe('rereading the Antigravity notice', () => {
  const tick = () => act(async () => { await new Promise((resolve) => { setImmediate(resolve); }); });
  const about = async (state: string) => {
    resetAgyNotice();
    noteAgyNotice({ needed: false, plugin: true });
    const status = vi.fn(async () => ({ state }));
    (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(false) }, shell: { openExternal: vi.fn() }, antigravity: { status } };
    render(<AboutPopup open onClose={() => {}} platform="desktop" version="1.3.1" />);
    await tick();
    return status;
  };

  it('an "Antigravity chats" entry opens the notice\'s own words and Google\'s terms, where Antigravity is set up', async () => {
    await about('signed-in');
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity chats' }));
    for (const words of agyNoticeWords(true)) expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Google's terms/i })).toBeInTheDocument();
  });

  it('is not there for someone without Antigravity', async () => {
    await about('signed-out');
    expect(screen.queryByRole('button', { name: 'Antigravity chats' })).toBeNull();
  });

  it('asks only what is already known, never starting Antigravity to check', async () => {
    const status = await about('signed-in');
    expect(status).toHaveBeenCalled();
    for (const call of status.mock.calls as unknown[][]) expect((call[0] as { refresh?: boolean } | undefined)?.refresh).not.toBe(true);
  });
});

// The Android app stopped shipping Termux's terminal and the Kotlin libraries with it; the licence list must name
// what is actually inside (the Alpine programs, build.gradle.kts's libraries).
it.each(['desktop', 'android'] as const)('the licences on %s no longer name the retired Termux terminal', (platformForTest) => {
  (window as any).claude = { analytics: { getOptIn: vi.fn().mockResolvedValue(false) } };
  render(<AboutPopup open onClose={() => {}} platform={platformForTest} version="1.3.1" />);
  const licences = () => screen.getByRole('button', { name: 'Open-source libraries' }).closest('section')!;
  fireEvent.click(screen.getByRole('button', { name: 'Open-source libraries' }));
  expect(licences().textContent).not.toContain('Termux');
  expect(licences().textContent).toContain(platformForTest === 'android' ? 'alpinelinux.org' : 'some of them GPL');
});
