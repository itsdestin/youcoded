// @vitest-environment jsdom
// The strip above the message box while a local model loads. On a GPU build the byte reading sits near
// zero, so an early pause must stay "Loading", not "finishing up".
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, screen } from '@testing-library/react';
import ModelLoadingBar from '../src/renderer/components/ModelLoadingBar';

const GB = 1024 ** 3;
const info = { modelId: 'Qwen3.8-27B-UD-Q8_K_XL', sizeBytes: 30 * GB };

function bar(loadedBytes: number) {
  return (
    <ModelLoadingBar modelState="loading" modelInfo={info} loadedBytes={loadedBytes}
      everResident={false} isThinking={false} onReload={() => {}} />
  );
}

afterEach(() => { vi.useRealTimers(); });

describe('ModelLoadingBar', () => {
  it('shows nothing for a model that is not loading and was never loaded, with no reply running', () => {
    // A failed open-time load, or a stopped engine: there is nothing to wait for.
    const { container } = render(
      <ModelLoadingBar modelState="unloaded" modelInfo={info} loadedBytes={null}
        everResident={false} isThinking={false} onReload={() => {}} />,
    );
    expect(container.textContent).toBe('');
  });

  it('a reply waking a sleeping model shows the loading strip', () => {
    render(
      <ModelLoadingBar modelState="sleeping" modelInfo={info} loadedBytes={null}
        everResident isThinking onReload={() => {}} />,
    );
    expect(screen.getByText('Loading')).toBeTruthy();
  });

  it('a pause early in a load still reads "Loading", not "finishing up"', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { rerender } = render(bar(0.2 * GB));
    rerender(bar(0.3 * GB));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('Loading')).toBeTruthy();
    expect(screen.queryByText(/finishing up/)).toBeNull();
  });

  it('a pause once the file is nearly all read switches to "finishing up"', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { rerender } = render(bar(10 * GB));
    rerender(bar(28 * GB));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText(/finishing up/)).toBeTruthy();
  });

  it('with no byte reading but a past load time, fills by time and says about how long', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    render(
      <ModelLoadingBar modelState="loading" modelInfo={info} loadedBytes={null} loadExpectedMs={20_000}
        everResident={false} isThinking={false} onReload={() => {}} />,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText(/about 15s left/)).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');
    // Past the usual time it stops claiming progress: back to a plain counter.
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByText(/25s/)).toBeTruthy();
  });

  it('shows time left once it has a steady reading speed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { rerender } = render(bar(0.1 * GB));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    // 6 GB in ~4 s → 24 GB left at that speed is about 15-20 s.
    rerender(bar(6 * GB));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByText(/about \d+s left/)).toBeTruthy();
  });
});


// A retried load is still one load: the bar must not restart or go backwards.
describe('ModelLoadingBar across a retried load', () => {
  const at = (modelState: 'loading' | 'unloaded', loadedBytes: number | null, isThinking: boolean) => (
    <ModelLoadingBar modelState={modelState} modelInfo={info} loadedBytes={loadedBytes} everResident={false} isThinking={isThinking} onReload={() => {}} />
  );
  const fill = (c: HTMLElement) => Number((c.querySelector('[role="progressbar"]') as HTMLElement | null)?.getAttribute('aria-valuenow') ?? 'NaN');

  it('the fill holds at its high point while the engine\'s reading drops to nothing between tries', () => {
    const { container, rerender } = render(at('loading', 15 * GB, true));
    expect(fill(container)).toBe(50);
    rerender(at('unloaded', null, true));            // the try failed; the turn is still waiting
    rerender(at('loading', 3 * GB, true));           // the next try starts from nothing
    expect(fill(container)).toBe(50);                // never backwards
    rerender(at('loading', 21 * GB, true));
    expect(fill(container)).toBe(70);                // and moves on once it passes the old high point
  });

  it('the seconds counter keeps counting across the dip instead of restarting from zero', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(at('loading', 1 * GB, true));   // under 5%: the plain seconds counter shows
    act(() => { vi.advanceTimersByTime(5000); });
    rerender(at('unloaded', null, true));
    rerender(at('loading', 1 * GB, true));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(container.textContent).toMatch(/\b[67]s\b/);
    expect(container.textContent).not.toMatch(/\b[0-2]s\b/);
  });

  it('a new send after the turn ended starts a fresh bar from the beginning', () => {
    const { container, rerender } = render(at('loading', 15 * GB, true));
    rerender(at('unloaded', null, false));           // the turn ended
    rerender(at('loading', 3 * GB, true));           // a later send
    expect(fill(container)).toBe(10);
  });

  it('says why the model is not loaded when it was not to save memory', () => {
    render(
      <ModelLoadingBar modelState="unloaded" modelInfo={info} loadedBytes={null} unloadReason="The local engine stopped unexpectedly."
        everResident isThinking={false} onReload={() => {}} />,
    );
    expect(screen.getByText('The local engine stopped unexpectedly.')).toBeTruthy();
    expect(screen.queryByText(/save memory/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Reload model' })).toBeTruthy();
  });
});
