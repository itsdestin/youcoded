// @vitest-environment jsdom
// The first setup screen's way past signing in: pair with the person's other devices first.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { W } from '../src/renderer/components/mesh/mesh-words';
import { setupIsUsable } from '../src/main/first-run';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { FirstRunState } from '../src/shared/first-run-types';

vi.mock('../src/renderer/components/brand/BrandLockup', () => ({ BrandWordmark: () => null }));
afterEach(() => { cleanup(); delete (window as any).claude; });

const state: FirstRunState = { currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 45, statusMessage: '', authMode: 'none', authComplete: false };

async function view(mesh: Record<string, unknown> | undefined) {
  const skip = vi.fn(async () => {});
  const ok = async () => ({ ok: true });
  (window as any).claude = {
    firstRun: { getState: async () => state, onStateChanged: () => () => {}, skip }, off: () => {}, capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: { openExternal: vi.fn() },
    mesh: mesh && { state: async () => mesh, onStateChanged: () => () => {}, onNoticesChanged: () => () => {}, joinCancel: ok, addClose: ok },
  };
  render(<FirstRunView onComplete={() => {}} />);
  await act(async () => {});
  return { skip };
}
const press = async (name: string | RegExp) => {
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name })); });
  await act(async () => {});
};
const mesh = { on: true, inSet: true, relay: 'ready', devices: [], hosting: null, joining: null, stale: null };
const card = new RegExp(W.setupJoinTitle);

describe('pairing from the first setup screen', () => {
  it('offers no card where devices cannot be paired', async () => {
    await view({ ...mesh, on: false });
    expect(screen.queryByRole('button', { name: card })).toBeNull();
  });
  it('the card opens the joining screen, and closing it returns to setup', async () => {
    const { skip } = await view(mesh);
    await press(card);
    expect(await screen.findByText(W.joinTypeTitle)).toBeTruthy();
    await press(/close/i);
    expect(screen.queryByText(W.joinTypeTitle)).toBeNull();
    expect(skip).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: card })).toBeTruthy();
  });
  it('ends setup once this device is in', async () => {
    const { skip } = await view({ ...mesh, joining: { stage: 'done', hostName: 'Laptop' } });
    await press(card);
    await press(W.done);
    expect(skip).toHaveBeenCalledTimes(1);
  });
});

describe('the next launch of a paired device with no assistant here', () => {
  const nothing = { isSignedIn: () => false, hasUsableProvider: async () => false, setupDownloadPending: () => false, antigravitySignedInLastTime: async () => false, detectAuth: async () => ({ installed: false }) };
  it('does not bring the setup screen back', async () => {
    expect(await setupIsUsable({ ...nothing, pairedWithDevices: async () => true })).toBe(true);
    expect(await setupIsUsable({ ...nothing, pairedWithDevices: async () => false })).toBe(false);
  });
});
