// @vitest-environment jsdom
// One answer to "can this device tell who is on", used by the popup, the Devices list, the project chip and refusals. No screen may call another device off without it.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { MeshPromptDialog } from '../src/renderer/components/MeshChatBits';
import { DeviceListBody } from '../src/renderer/components/mesh/DevicesViews';
import { syncPillFor } from '../src/renderer/components/sync-dot-state';
import { failureWords } from '../src/renderer/components/mesh/mesh-words';
import { resetReach, useReach } from '../src/renderer/components/mesh/reach';

const HERE = 'This device is offline right now.';
let whoIsOn: 'starting' | 'unknown' | undefined;
const noNetwork = () => vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
beforeEach(() => {
  resetReach(); whoIsOn = 'unknown';
  (window as unknown as { claude: unknown }).claude = { mesh: { state: async () => ({ on: true, inSet: true, whoIsOn }), onNoticesChanged: () => () => undefined } };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

let reach = '';
function Probe() { reach = useReach(); return null; }
const answered = async (want: string) => { render(<Probe />); await waitFor(() => expect(reach).toBe(want)); };
const fact = { chatId: 'claude-code:c', deviceName: 'Laptop', isThisDevice: false, deviceOnline: false, contents: 'elsewhere', runtime: 'claude-code' } as never;
const popup = () => render(<MeshPromptDialog prompt={{ kind: 'offline', fact }} onContinue={() => {}} onClose={() => {}} />);
const laptop = { id: 'lap', name: 'Laptop', platform: 'linux', isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, path: 'offline' as const };
const waiting = { enabled: true, spaces: [], recentEvents: [], mesh: [{ id: 'm', kind: 'project' as const, root: '/p', mesh: true as const }], waiting: [{ folder: '/p', device: 'Laptop' }] };

describe('no network', () => {
  it('the popup has the one sentence as its title and no "Laptop is offline"', async () => {
    noNetwork(); await answered('offline'); popup();
    expect(screen.getByText(HERE)).toBeInTheDocument();
    expect(screen.queryByText(/Laptop is offline|which is offline/)).toBeNull();
  });
  it('the waiting chip names nobody, even while main still names one', async () => {
    noNetwork(); await answered('offline');
    expect(syncPillFor('/p', waiting)).toEqual({ tone: 'neutral', short: 'Waiting', detail: HERE });
  });
  it('a refusal is about this device', async () => {
    noNetwork(); await answered('offline');
    expect(failureWords({ reason: 'device-offline' })).toEqual({ message: HERE });
  });
});

describe('the server does not answer', () => {
  it('the Devices list shows no online word for the others, and "Last on" stays', async () => {
    await answered('unreachable');
    render(<DeviceListBody devices={[laptop, { ...laptop, id: 'old', name: 'Attic', lastSeenMs: Date.now() - 600_000 }]} now={Date.now()} onRemove={() => {}} inSet />);
    expect(screen.queryByText(/Offline|Waiting/)).toBeNull();
    expect(screen.getByText(/^Last on /)).toBeInTheDocument();
  });
  it('the popup and a refusal claim nothing about either device', async () => {
    await answered('unreachable'); popup();
    expect(screen.queryByText(/offline/)).toBeNull();
    expect(failureWords({ reason: 'device-offline' })).toEqual({ general: true });
  });
});

it('just after launch every surface holds: the popup says nothing about who is off', async () => {
  whoIsOn = 'starting'; await answered('starting'); await act(async () => { popup(); });
  expect(screen.queryByText(/offline/)).toBeNull();
});
