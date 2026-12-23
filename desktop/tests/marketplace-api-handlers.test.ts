// A just-installed item becomes votable without a relaunch: the Worker gates voting on the installed set, and one
// install surfaces more ids than the one clicked (a plugin's skills, a whole bundle).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const reconcileInstalls = vi.fn();
vi.mock('../src/main/install-reconcile', () => ({ reconcileInstalls: (...a: unknown[]) => reconcileInstalls(...a) }));

const postInstall = vi.fn();
vi.mock('../src/renderer/state/marketplace-api-client', () => ({
  MARKETPLACE_API_HOST: 'https://example.invalid',
  MarketplaceApiError: class extends Error { status = 0; },
  createMarketplaceApiClient: () => new Proxy({ postInstall }, {
    // Every other endpoint is irrelevant here; answer with a no-op so
    // registration doesn't need the full client surface.
    get: (t: Record<string, unknown>, k: string) => t[k] ?? (() => Promise.resolve(undefined)),
  }),
}));
vi.mock('../src/main/social-handlers', () => ({ notifySignedOut: vi.fn() }));

import { registerMarketplaceApiHandlers } from '../src/main/marketplace-api-handlers';
import { marketplaceChannels } from '../src/main/ipc/marketplace';

// marketplace:install is a table entry: registerMarketplaceApiHandlers binds the client, then the test runs the entry.
const call = (name: string, payload: unknown) =>
  marketplaceChannels.find((d) => d.name === name)!.handler(payload, { door: 'desktop', runtime: null, broadcast: vi.fn() });

beforeEach(() => {
  reconcileInstalls.mockReset();
  postInstall.mockReset().mockResolvedValue(undefined);
});

const store = { getToken: () => 'tok', setToken: vi.fn(), setSession: vi.fn(), getUser: () => null } as never;
const skills = { getInstalled: async () => [{ id: 'superpowers' }, { id: 'superpowers:brainstorming' }] };

describe('marketplace:install', () => {
  it('reports the full installed set after recording the clicked id', async () => {
    registerMarketplaceApiHandlers(store, skills);
    const res = await call('marketplace:install', { pluginId: 'superpowers/brainstorming' });
    expect(res).toEqual({ ok: true, value: undefined });
    expect(postInstall).toHaveBeenCalledWith('superpowers/brainstorming');
    expect(reconcileInstalls).toHaveBeenCalledWith(store, skills);
  });

  it('does not reconcile when the install report itself failed', async () => {
    postInstall.mockRejectedValue(new Error('offline'));
    registerMarketplaceApiHandlers(store, skills);
    const res = await call('marketplace:install', 'x');
    expect(res).toMatchObject({ ok: false });
    expect(reconcileInstalls).not.toHaveBeenCalled();
  });
});
