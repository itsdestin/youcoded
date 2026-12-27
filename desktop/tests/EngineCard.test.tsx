// @vitest-environment jsdom
// EngineCard: the engine update route, the hardware fact line, a rejected switch.
// The only way an installed engine gets a newer pinned build: bumping ENGINE_VERSION upgrades nobody,
// since installed() accepts any complete install and "Install" is hidden once any engine exists.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup, waitFor, fireEvent } from '@testing-library/react';
import EngineCard from '../src/renderer/components/EngineCard';
import { DEFAULT_ENGINE_SPEED } from '../src/shared/engine-types';

function mountClaude(status: Record<string, unknown>, install = vi.fn(async () => status)) {
  (globalThis as any).window.claude = {
    engine: {
      status: vi.fn(async () => status),
      install,
      restart: vi.fn(async () => status),
      onInstallProgress: vi.fn(() => () => {}),
      onStatusChanged: vi.fn(() => () => {}),
    },
    models: { setBackend: vi.fn(async () => {}) },
  };
  return install;
}

const installed = (version: string, pinned: string) => ({
  installed: true,
  installedVersion: version,
  pinnedVersion: pinned,
  backend: 'vulkan',
  state: 'stopped' as const,
  cacheDir: '/cache',
  contextSize: 32768,
});

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('EngineCard — engine update route', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { cleanup(); });

  it('offers Update when the installed engine is older than the pinned one', async () => {
    mountClaude(installed('b9992', 'b10665'));
    const { getByText } = render(<EngineCard />);
    await flush();
    await waitFor(() => expect(getByText('Update')).toBeTruthy());
    // The copy must say what the update is FOR — a bare version number tells a
    // non-developer nothing about whether they need it.
    expect(getByText(/won't load/i)).toBeTruthy();
  });

  it('Update calls engine.install(), which fetches the PINNED build', async () => {
    const install = mountClaude(installed('b9992', 'b10665'));
    const { getByText } = render(<EngineCard />);
    await flush();
    await waitFor(() => expect(getByText('Update')).toBeTruthy());
    await act(async () => { fireEvent.click(getByText('Update')); });
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('offers nothing when the installed engine already matches the pin', async () => {
    mountClaude(installed('b10665', 'b10665'));
    const { queryByText } = render(<EngineCard />);
    await flush();
    expect(queryByText('Update')).toBeNull();
    expect(queryByText('Install')).toBeNull();
  });

  it('still shows Install — not Update — when nothing is installed', async () => {
    mountClaude({
      installed: false, installedVersion: null, pinnedVersion: 'b10665',
      backend: null, state: 'not-installed' as const, cacheDir: '/cache', contextSize: 32768,
    });
    const { getByText, queryByText } = render(<EngineCard />);
    await flush();
    await waitFor(() => expect(getByText('Install')).toBeTruthy());
    expect(queryByText('Update')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T19 — the fact line's two live numbers.
// ---------------------------------------------------------------------------
describe('EngineCard — the live hardware fact line', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { cleanup(); });

  const running = (extra: Record<string, unknown>) => ({
    installed: true,
    installedVersion: 'b10665',
    pinnedVersion: 'b10665',
    backend: 'vulkan',
    state: 'running' as const,
    cacheDir: '/cache',
    contextSize: 32768,
    ...extra,
  });

  async function line(status: Record<string, unknown>) {
    mountClaude(status);
    const { container } = render(<EngineCard />);
    await flush();
    return container.textContent ?? '';
  }

  it('shows both rates from a real b10665 reading, rounded', async () => {
    // The captured b10665 numbers: 84.057… reading, 37.821… writing.
    const text = await line(running({
      deviceName: 'AMD Radeon 8060S Graphics',
      loadedModelsBytes: 9_527_502_048,
      lastReply: { promptPerSecond: 84.05715886803026, generatePerSecond: 37.821109441135555 },
    }));
    // WHY loose: the numbers and their rounding are the facts; the sentence around them is not pinned.
    expect(text).toMatch(/\b9\.5\b/);
    expect(text).toMatch(/\b84\b/);
    expect(text).toMatch(/\b38\b/);
  });

  it('shows the write rate alone when the prompt came out of the cache', async () => {
    // A fully-cached prompt has no reading work to time. The card must not
    // print "0 read", and must not drop the write rate it does have.
    const text = await line(running({ lastReply: { generatePerSecond: 37.821109441135555 } }));
    expect(text).toMatch(/\b38\b/); // the write rate it does have
    expect(text).not.toMatch(/\bread\b/); // no reading rate (whole word, so 'ready' cannot trip it)
    expect(text).not.toContain('NaN');
  });

  it('says nothing about speed or memory before either has been measured', async () => {
    // Absent, not zero: no reply has been sent and the engine has not been
    // polled, so the card must not assert "nothing loaded" or a speed.
    const text = await line(running({}));
    expect(text).not.toContain('last reply');
    expect(text).not.toContain('nothing loaded');
  });

  it('says "nothing loaded" only when the engine was actually asked', async () => {
    expect(await line(running({ loadedModelsBytes: 0 }))).toContain('nothing loaded');
  });
});

// Electron wraps a rejected invoke as `Error invoking remote method '<channel>': Error: …`; that prefix
// must never reach the card.
describe('EngineCard — what a rejected switch actually reads like', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { cleanup(); });

  const REFUSAL = 'Kept the current engine: the ROCm build found no graphics chip it can use '
    + '— it reported: llvmpipe (LLVM 22.1.6, 256 bits). Nothing was changed.';

  it('strips the IPC wrapper off a refused switch, leaving the sentence alone', async () => {
    const status = {
      ...installed('b10665', 'b10665'), speed: { ...DEFAULT_ENGINE_SPEED },
      backendOptions: [{ backend: 'rocm', label: 'Try ROCm (AMD) — usually slower in real use', state: 'ready' }],
    };
    (globalThis as any).window.claude = {
      engine: {
        status: vi.fn(async () => status),
        install: vi.fn(async () => status),
        restart: vi.fn(async () => status),
        onInstallProgress: vi.fn(() => () => {}),
        onStatusChanged: vi.fn(() => () => {}),
      },
      models: {
        setBackend: vi.fn(async () => {
          throw new Error(`Error invoking remote method 'engine:set-backend': Error: ${REFUSAL}`);
        }),
      },
    };
    const { getByText, queryByText, getByTestId } = render(<EngineCard showDetails />);
    await flush();
    // ROCm is an optional build in the settings window, under Advanced.
    await waitFor(() => expect(getByText('Settings')).toBeTruthy());
    await act(async () => { fireEvent.click(getByText('Settings')); });
    await act(async () => { fireEvent.click(getByText('Advanced')); });
    await waitFor(() => expect(getByText('Switch')).toBeTruthy());
    await act(async () => { fireEvent.click(getByText('Switch')); });
    await waitFor(() => expect(getByText(REFUSAL)).toBeTruthy());
    // In the window the button is in, not on the card behind it.
    expect(getByTestId('engine-settings').contains(getByText(REFUSAL))).toBe(true);
    // Asserted as an absence too: a substring match on the sentence would pass
    // with the whole wrapper still glued to the front of it.
    expect(queryByText(/invoking remote method/)).toBeNull();
  });
});

describe('EngineCard — first status check fails', () => {
  afterEach(() => { cleanup(); });
  it('shows an error with Try again instead of nothing, and Try again re-runs the check', async () => {
    mountClaude(installed('b1', 'b1'));
    const status = vi.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValue(installed('b1', 'b1'));
    (globalThis as any).window.claude.engine.status = status;
    const { getByText, queryByText } = render(<EngineCard />);
    await waitFor(() => expect(getByText("Couldn't load the engine status.")).toBeTruthy());
    fireEvent.click(getByText('Try again'));
    await waitFor(() => expect(queryByText("Couldn't load the engine status.")).toBeNull());
    expect(status).toHaveBeenCalledTimes(2);
  });
});

describe('EngineCard — an install it did not start', () => {
  afterEach(() => { cleanup(); });
  const running = {
    ...installed('b1', 'b1'), installed: false, installedVersion: null, state: 'not-installed' as const,
    installing: true, installProgress: { kind: 'download', receivedBytes: 20_000_000, totalBytes: 40_000_000 },
  };

  it('shows its progress instead of offering Install again', async () => {
    mountClaude(running);
    const { getByText, queryByText } = render(<EngineCard />);
    await flush();
    await waitFor(() => expect(getByText('Installing…')).toBeTruthy());
    expect(getByText(/Downloading… 20 MB of/)).toBeTruthy();
    expect(queryByText('Install')).toBeNull();
  });

  it('its failure is shown, with Try again', async () => {
    const install = mountClaude(running);
    let push: (p: unknown) => void = () => {};
    (window as any).claude.engine.onInstallProgress = vi.fn((cb) => { push = cb; return () => {}; });
    const { getByText } = render(<EngineCard />);
    await flush();
    act(() => push({ kind: 'error', message: 'The engine download kept failing.' }));
    expect(getByText('The engine download kept failing.')).toBeTruthy();
    await act(async () => { fireEvent.click(getByText('Try again')); });
    expect(install).toHaveBeenCalledTimes(1);
  });
});

describe('EngineCard — AMD software check', () => {
  afterEach(() => { cleanup(); });

  it('a failed check says so in the box with Try again; Check again answers "Still not found"', async () => {
    mountClaude({ ...installed('b1', 'b1'), speed: {}, backendOptions: [{ backend: 'rocm', state: 'needs-prereqs' }] });
    const prereqs = vi.fn()
      .mockRejectedValueOnce(new Error('the check did not run'))
      .mockResolvedValue({ satisfied: false, command: 'sudo pacman -S rocm' });
    (window as any).claude.engine.prereqs = prereqs;
    const { getByText, queryByText } = render(<EngineCard showDetails />);
    await flush();
    fireEvent.click(getByText('Settings'));
    fireEvent.click(getByText('Advanced'));
    await act(async () => { fireEvent.click(getByText('Set up')); });
    expect(getByText('the check did not run')).toBeTruthy();
    expect(queryByText('Checking this computer…')).toBeNull();
    await act(async () => { fireEvent.click(getByText('Try again')); });
    expect(queryByText('the check did not run')).toBeNull();
    expect(queryByText('Still not found.')).toBeNull();
    await act(async () => { fireEvent.click(getByText('Check again')); });
    expect(getByText('Still not found.')).toBeTruthy();
  });
});
