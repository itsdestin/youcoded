// @vitest-environment jsdom
// A chat another device runs is switched on that device: its list is that device's models, and with that device off nothing opens.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, act } from '@testing-library/react';
import ModelPickerPopup from '../src/renderer/components/ModelPickerPopup';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

afterEach(() => { cleanup(); resetWatchStates(); delete (window as any).claude; });

const watch = (state: string) => applyWatchState({ sessionId: 'w1', hostDevice: 'h', version: 'v', state });
function mount(provider: 'native' | 'antigravity' = 'native') {
  const theirs = { native: [{ providerId: 'p', modelId: 'm1', label: 'Their Model' }], providerLabels: { p: 'Their Provider' }, providerTypes: { p: 'openrouter' }, binding: null };
  if (provider === 'antigravity') theirs.native[0].providerId = 'antigravity';
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    modes: { get: vi.fn().mockResolvedValue({}), set: vi.fn() },
    providers: { list: vi.fn().mockResolvedValue([{ id: 'mine', label: 'My Provider', type: 'openrouter', ready: true }]), catalog: vi.fn().mockResolvedValue([{ id: 'm2', providerId: 'mine', label: 'My Model' }]) },
    native: { switchModel: vi.fn(), sessionsList: vi.fn().mockResolvedValue([]) },
    models: { onDownloadProgress: () => () => {} },
    mesh: { watchCall: vi.fn().mockResolvedValue({ ok: true, result: theirs }) },
  };
  const onClose = vi.fn();
  render(<ModelPickerPopup open onClose={onClose} sessionId="w1" currentModel={null} onSelectModel={vi.fn()} sendPtyCommand={vi.fn(() => true)} provider={provider} />);
  return { onClose, watchCall: (window as any).claude.mesh.watchCall as ReturnType<typeof vi.fn> };
}

describe('the model list of a chat another device runs', () => {
  it('lists that device\'s models, none of this device\'s', async () => {
    watch('live');
    mount();
    expect(await screen.findByText('Their Model')).toBeInTheDocument();
    expect(screen.queryByText('My Model')).toBeNull();
  });
  it('does the same for an Antigravity chat', async () => {
    watch('live');
    mount('antigravity');
    expect(await screen.findByText('Their Model')).toBeInTheDocument();
    expect(screen.queryByText('My Model')).toBeNull();
  });
  it('asks again when the answer does not arrive', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      watch('live');
      const { watchCall } = mount();
      watchCall.mockResolvedValueOnce({ ok: false, reason: 'no-answer' });
      await vi.advanceTimersByTimeAsync(3500);
      expect(await screen.findByText('Their Model')).toBeInTheDocument();
      expect(watchCall.mock.calls.filter((c) => c[1] === 'models:available').length).toBeGreaterThan(1);
    } finally { vi.useRealTimers(); }
  });
  it('closes when that device is off', async () => {
    watch('live');
    const { onClose } = mount();
    await screen.findByText('Their Model');
    act(() => watch('host-offline'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
