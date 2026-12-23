// @vitest-environment jsdom
// Many chats announced in one go (a phone catching up) must not make React warn about one component
// updating another mid-render (card #88). The real App over the workbench's fake backend.
import { it, expect, vi, beforeAll, afterEach } from 'vitest';
import { act, cleanup } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { mountBusyApp, FAKE_TIMERS } from './helpers/busy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 120_000);
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('takes twenty announcements at once without a render-phase update warning', async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const errors = vi.spyOn(console, 'error');
  const app = await mountBusyApp({ sessions: 1, strict: true });
  await act(async () => {
    for (let i = 0; i < 20; i++) void window.claude.session.create({ name: `late ${i}`, cwd: '/home/destin/busy-app', provider: i % 2 ? 'native' : 'claude' } as any);
  });
  await app.wait(2000);
  const warned = errors.mock.calls.map((c) => c.map(String).join(' ')).filter((m) => m.includes('Cannot update a component'));
  expect(warned).toEqual([]);
  expect(app.crashes()).toEqual([]);
});
