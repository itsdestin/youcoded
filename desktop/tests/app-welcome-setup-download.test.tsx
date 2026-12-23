// @vitest-environment jsdom
// Setup finished on "Use a local model": there is no chat yet, so the new-chat screen itself has to say the model is
// still downloading, and offer Resume after a restart.
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountAgyApp } from './helpers/mount-agy-app';
import { useNativeBinding } from '../src/renderer/components/RuntimeBinding';
import { REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

async function welcome(status: unknown, resume = vi.fn(async () => {})) {
  await mountAgyApp({ sessions: [], beforeRender: () => {
    const { firstRun } = window.claude as any;
    (window.claude as any).firstRun = new Proxy(firstRun, { get: (t, k) => (
      k === 'localDownload' ? async () => status : k === 'resumeLocalDownload' ? resume : Reflect.get(t, k)) });
  } });
  await screen.findByLabelText('Settings', {}, { timeout: 15_000 });
  return resume;
}

describe('the new-chat screen while the setup model is not here yet', () => {
  it('shows the download and its progress', async () => {
    await welcome({ state: 'downloading', modelLabel: 'Qwen 9B', percent: 40, minutesLeft: 3 });
    expect(await screen.findByText('Downloading Qwen 9B')).toBeTruthy();
  });

  it('offers Resume for a download that stopped', async () => {
    const resume = await welcome({ state: 'stopped', modelLabel: 'Qwen 9B', percent: 40, minutesLeft: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Resume download' }));
    expect(resume).toHaveBeenCalled();
  });
});

describe('the new-chat form relists models', () => {
  it('when the model runner finishes installing', async () => {
    let push: (s: unknown) => void = () => {};
    const list = vi.fn(async () => []);
    (window as any).claude = {
      capabilities: { ...REMOTE_SCREEN_CAPABILITIES, nativeSessions: true },
      providers: { list, catalog: async () => [] },
      engine: { onStatusChanged: (cb: (s: unknown) => void) => { push = cb; return () => {}; } },
    };
    renderHook(() => useNativeBinding({ active: true, runtime: 'native', binding: null, setBinding: () => {} }));
    await act(async () => {});
    const before = list.mock.calls.length;
    await act(async () => { push({ installed: false }); });
    expect(list.mock.calls.length).toBe(before);
    await act(async () => { push({ installed: true }); });
    await act(async () => { push({ installed: true }); });
    expect(list.mock.calls.length).toBe(before + 1);
  });
});

describe('the new-chat form relists models', () => {
  it('when the model picked was connected after the form read its list (LM Studio from Settings)', async () => {
    const mine = { id: 'mine', ready: true, type: 'openai-compatible' };
    const added = { id: 'lms', ready: true, type: 'openai-compatible' };
    let connected = false;
    (window as any).claude = {
      capabilities: { ...REMOTE_SCREEN_CAPABILITIES, nativeSessions: true },
      providers: {
        list: async () => (connected ? [mine, added] : [mine]),
        catalog: async () => [{ providerId: 'mine', id: 'm' }, ...(connected ? [{ providerId: 'lms', id: 'qwen' }] : [])],
      },
      engine: { onStatusChanged: () => () => {} },
    };
    const { result, rerender } = renderHook(
      ({ binding }) => useNativeBinding({ active: true, runtime: 'native', binding, setBinding: () => {} }),
      { initialProps: { binding: { providerId: 'mine', modelId: 'm' } } },
    );
    await act(async () => {});
    connected = true;
    await act(async () => { rerender({ binding: { providerId: 'lms', modelId: 'qwen' } }); });
    expect(result.current.effectiveBinding).toEqual({ providerId: 'lms', modelId: 'qwen' });
    expect(result.current.nativeCreateBlocked).toBe(false);
  });
});
