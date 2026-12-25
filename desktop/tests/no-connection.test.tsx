// @vitest-environment jsdom
// With no connection of its own, this device says so; it never says another device is off.
import { describe, expect, it, vi } from 'vitest';

describe('words while this device cannot tell who is on', () => {
  it('a waiting project says only "Waiting", and a refusal names this device, not the other', async () => {
    let changed: () => void = () => undefined;
    let noConnection = false;
    (window as unknown as { claude: unknown }).claude = { mesh: { state: async () => ({ on: true, ...(noConnection ? { noConnection: true } : {}) }), onNoticesChanged: (cb: () => void) => { changed = cb; return () => undefined; } } };
    const { syncPillFor } = await import('../src/renderer/components/sync-dot-state');
    const { failureWords } = await import('../src/renderer/components/mesh/mesh-words');
    const status = { enabled: true, spaces: [], recentEvents: [], mesh: [{ id: 'm', kind: 'project' as const, root: '/p', mesh: true as const }], waiting: [{ folder: '/p', device: '' }] };
    expect(syncPillFor('/p', status as never)).toEqual({ tone: 'neutral', short: 'Waiting', detail: '' });
    expect(failureWords({ reason: 'device-offline' })).toEqual({ message: 'That device is not connected right now. Try again when it is on.' });
    noConnection = true;
    changed();
    await vi.waitFor(() => expect(failureWords({ reason: 'device-offline' })).toEqual({ message: 'This device is offline right now.' }));
    expect(failureWords({ reason: 'chat-unreachable' }, 'Laptop')).toEqual({ message: 'This device is offline right now.' });
  });
});
