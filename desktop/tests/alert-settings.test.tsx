// @vitest-environment jsdom
// Settings → Notifications, the computer-alert half (renderer/components/AlertSettings.tsx).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { AlertsSection, useAlertSettings } from '../src/renderer/components/AlertSettings';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

const Harness = () => <AlertsSection alerts={useAlertSettings()} />;
async function mount(over: Record<string, unknown> = {}, capabilities = DESKTOP_WINDOW_CAPABILITIES) {
  const saved = { replyFinished: true, waiting: true, supported: true };
  const alerts = {
    get: vi.fn(async () => saved),
    set: vi.fn(async (patch: object) => ({ ...saved, ...patch })),
    test: vi.fn(async () => ({ ok: true })),
    ...over,
  };
  (window as any).claude = { capabilities, alerts };
  await act(async () => { render(<Harness />); });
  return alerts;
}
const click = async (name: string, role = 'button') => { await act(async () => { fireEvent.click(screen.getByRole(role, { name })); }); };
const on = (name: string) => screen.getByRole('switch', { name }).getAttribute('aria-checked') === 'true';

describe('computer alert settings', () => {
  it('are not offered, or asked for, on a phone or in a browser', async () => {
    const alerts = await mount({}, REMOTE_SCREEN_CAPABILITIES);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(alerts.get).not.toHaveBeenCalled();
  });

  it('change one switch at a time', async () => {
    const alerts = await mount();
    await click('Reply finished', 'switch');
    expect(alerts.set).toHaveBeenCalledWith({ replyFinished: false });
    expect([on('Reply finished'), on('Waiting for you')]).toEqual([false, true]);
  });

  it('put a switch back and say so when it cannot be saved', async () => {
    await mount({ set: vi.fn(async () => { throw new Error('disk full'); }) });
    await click('Waiting for you', 'switch');
    expect(on('Waiting for you')).toBe(true);
    expect(screen.getByText('That could not be saved.')).toBeTruthy();
  });

  it('say so beside the switches on a computer that cannot show alerts', async () => {
    await mount({ get: vi.fn(async () => ({ replyFinished: true, waiting: true, supported: false })) });
    expect(screen.getByText("This computer can't show alerts.")).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Reply finished' }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Send a test' })).toBeNull();
  });

  it('show a refused alert, and drop it once a test works', async () => {
    await mount({ get: vi.fn(async () => ({ replyFinished: true, waiting: true, supported: true, failure: 'refused' })) });
    expect(screen.getByText("Your computer didn't show the alert.")).toBeTruthy();
    await click('Try again');
    expect(screen.queryByText("Your computer didn't show the alert.")).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Sent.');
  });
});
