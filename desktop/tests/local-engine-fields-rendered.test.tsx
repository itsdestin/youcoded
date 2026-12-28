// @vitest-environment jsdom
// Fields main computes that the engine card must draw; dropping one is invisible to types and main's tests. Each guard
// is a PAIR: shown when set, ABSENT when the field is missing.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import EngineCard from '../src/renderer/components/EngineCard';
import { DEFAULT_ENGINE_SPEED } from '../src/shared/engine-types';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });


// ── The engine card ──────────────────────────────────────────────────────────

const RUNNING = {
  installed: true, installedVersion: 'b10665', pinnedVersion: 'b10665',
  backend: 'vulkan', state: 'running' as const, cacheDir: '/cache', contextSize: 32768,
  speed: { ...DEFAULT_ENGINE_SPEED },
};

function mountEngine(status: Record<string, unknown>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = {
    engine: {
      status: vi.fn(async () => status),
      install: vi.fn(async () => status),
      restart: vi.fn(async () => status),
      setContext: vi.fn(async () => status),
      setConfig: vi.fn(async () => status),
      onInstallProgress: vi.fn(() => () => {}),
      onStatusChanged: vi.fn(() => () => {}),
    },
    models: { setBackend: vi.fn(async () => {}) },
  };
}

const DETAILS = 'Engine settings';

/** Render the card with its details. */
async function renderCard(status: Record<string, unknown>) {
  mountEngine(status);
  render(<EngineCard showDetails />);
  await waitFor(() => expect(screen.getByText(DETAILS)).toBeTruthy());
}

/** Open the settings window from the card. */
async function openWindow(status: Record<string, unknown>) {
  await renderCard(status);
  await act(async () => { fireEvent.click(screen.getByText('Settings')); });
  await waitFor(() => expect(screen.getByTestId('engine-settings')).toBeTruthy());
}

/** …and its Advanced fold, where speed, memory and the optional engine builds live. */
async function renderAdvanced(status: Record<string, unknown>) {
  await openWindow(status);
  await act(async () => { fireEvent.click(screen.getByText('Advanced')); });
  await waitFor(() => expect(screen.getByTestId('engine-advanced')).toBeTruthy());
}

const NOT_IN_FORCE = 'Each model’s own settings are off right now';
const OS_ERROR = "EACCES: permission denied, open '/home/d/.youcoded/engine/models.ini'";

describe('the engine card', () => {
  it('T7: says per-model settings are off, and QUOTES the reason it was given', async () => {
    mountEngine({ ...RUNNING, modelSettingsInForce: false, modelSettingsError: OS_ERROR });
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText(NOT_IN_FORCE)).toBeTruthy());
    // Both sentences, not just a fragment: what is happening, and that it is not
    // permanent. Deleting either one left every other assertion true.
    expect(screen.getByText(/Every model is running on the engine’s own settings\./)).toBeTruthy();
    expect(screen.getByText(/It tries again the next time the engine starts\./)).toBeTruthy();
    // The OS's own words, not just "something went wrong".
    const cause = screen.getByText(OS_ERROR);
    expect(cause).toBeTruthy();
    expect(cause.className).toContain('break-words');
    // A cause we HAVE is the specific+accurate shape — no Report bug / Diagnose.
    expect(screen.queryByText('Diagnose with the assistant')).toBeNull();
  });

  it('T7: with NO reason available, stays non-committal and offers the two standard actions', async () => {
    // docs/error-message-standards.md: general is allowed, general with an
    // invented cause is not — and a general message with no next step is not
    // either.
    mountEngine({ ...RUNNING, modelSettingsInForce: false, modelSettingsError: null });
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText(NOT_IN_FORCE)).toBeTruthy());
    expect(screen.getByText('Report bug')).toBeTruthy();
    expect(screen.getByText('Diagnose with the assistant')).toBeTruthy();
    expect(screen.getByText(/gave no reason we can show you/)).toBeTruthy();
  });

  it('T7: the two actions on the no-reason message actually DO something', async () => {
    // Wired to nothing, this is a general error with no next step — which the
    // standard disallows just as firmly as an invented cause. Making
    // "Diagnose with the assistant" a no-op left every other assertion green.
    mountEngine({ ...RUNNING, modelSettingsInForce: false, modelSettingsError: null });
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText('Diagnose with the assistant')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByText('Diagnose with the assistant')); });
    // The bug-report dialog's title, which nothing else on this card renders.
    await waitFor(() => expect(screen.getByText('Submit a ticket')).toBeTruthy());
  });

  it('T7: the message is NOT hidden behind the expanded details panel', async () => {
    // `showDetails` is false wherever the card sits outside Local models. Gated
    // on it, this message would never reach anyone who does not open that panel
    // — and it is about their models being silently ignored.
    mountEngine({ ...RUNNING, modelSettingsInForce: false, modelSettingsError: OS_ERROR });
    render(<EngineCard />);
    await waitFor(() => expect(screen.getByText(NOT_IN_FORCE)).toBeTruthy());
    expect(screen.getByText(OS_ERROR)).toBeTruthy();
    // …and the details really are collapsed, so this is not a false pass.
    expect(screen.queryByText(DETAILS)).toBeNull();
  });

  it('T7: says nothing when those settings ARE in force', async () => {
    mountEngine({ ...RUNNING, modelSettingsInForce: true });
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText(DETAILS)).toBeTruthy());
    expect(screen.queryByText(NOT_IN_FORCE)).toBeNull();
  });

  it('T7: says nothing when the engine is not running', async () => {
    // `undefined` is not `false`.
    mountEngine({ ...RUNNING, state: 'stopped' as const });
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText(DETAILS)).toBeTruthy());
    expect(screen.queryByText(NOT_IN_FORCE)).toBeNull();
  });

  it('T7: says nothing when the engine IS running but the field is absent', async () => {
    // A remote client of an older desktop is running with no answer: it must not be told its settings are ignored
    // (`state === 'running' && !modelSettingsInForce` would).
    const { modelSettingsInForce, ...noAnswer } = { ...RUNNING, modelSettingsInForce: true };
    mountEngine(noAnswer);
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText(DETAILS)).toBeTruthy());
    expect(screen.queryByText(NOT_IN_FORCE)).toBeNull();
    expect(screen.queryByText('Diagnose with the assistant')).toBeNull();
  });

  it('says a saved setting waits for the reply on screen', async () => {
    await renderCard({ ...RUNNING, configApplyPending: true, configApplyWaitingForReply: true });
    expect(screen.getByTestId('engine-apply-pending').textContent).toContain('Applies after the current reply.');
  });

  it('does NOT blame a reply when the machine is idle', async () => {
    // `configApplyPending` is true from the moment a change is queued, including
    // a restart on a machine with nothing running — where the change lands a
    // poll interval later and there is no reply anywhere in sight.
    await renderCard({ ...RUNNING, configApplyPending: true, configApplyWaitingForReply: false });
    const line = screen.getByTestId('engine-apply-pending').textContent ?? '';
    expect(line).toContain('Applying now');
    expect(line).not.toContain('current reply');
  });

  it('says nothing about waiting when nothing is pending', async () => {
    await renderCard(RUNNING);
    expect(screen.queryByTestId('engine-apply-pending')).toBeNull();
  });

  it('shows the REAL failure when applying a saved setting went wrong', async () => {
    await renderCard({ ...RUNNING, configApplyError: 'EACCES: permission denied, open ’/home/d/.youcoded/engine/models.ini’' });
    expect(screen.getByText(/EACCES: permission denied/)).toBeTruthy();
  });

  it('shows no failure line when applying went fine', async () => {
    await renderCard({ ...RUNNING, configApplyError: null });
    expect(screen.queryByText(/EACCES/)).toBeNull();
  });

  it('draws the settings from the status, and NOT from a copy of the defaults', async () => {
    // A value under Advanced that is off its default opens the fold, so it is never changed out of sight.
    await openWindow({ ...RUNNING, contextSize: 131072, speed: { ...DEFAULT_ENGINE_SPEED, speculative: false, compress: 'half' } });
    expect(screen.getByLabelText('Guess ahead').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByLabelText('Compress context memory').textContent).toContain('Half');
    expect(screen.getByLabelText('Context length').textContent).toContain('128k');
    // Three values off their defaults, three marks.
    expect(screen.getAllByLabelText('Changed from default')).toHaveLength(3);
  });

  it('offers no settings window when the host reports no settings', async () => {
    // An older desktop reached from a phone: defaults drawn here would assert a state nobody reported.
    const { speed, ...noSpeed } = RUNNING;
    mountEngine(noSpeed);
    render(<EngineCard showDetails />);
    await waitFor(() => expect(screen.getByText('Local engine')).toBeTruthy());
    // settle (negative assertion): the status has landed, and the row is not drawn.
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Settings')).toBeNull();
  });

  it('nothing is saved until Apply, which sends every change in ONE call', async () => {
    await openWindow(RUNNING);
    await act(async () => { fireEvent.click(screen.getByLabelText('Guess ahead')); });
    expect(window.claude.engine.setConfig).not.toHaveBeenCalled();
    expect(screen.getByText('1 change waiting.')).toBeTruthy();
    expect(screen.getByText('Apply restarts the engine.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Apply')); });
    expect(window.claude.engine.setConfig).toHaveBeenCalledTimes(1);
    expect(window.claude.engine.setConfig).toHaveBeenCalledWith({ speed: { speculative: false } });
  });

  it('a REFUSED Apply shows the engine’s words and keeps the change waiting', async () => {
    await openWindow(RUNNING);
    (window.claude.engine.setConfig as any).mockRejectedValue(
      new Error("Error invoking remote method 'engine:set-config': Error: error: invalid argument: --parallel"),
    );
    await act(async () => { fireEvent.click(screen.getByLabelText('Guess ahead')); });
    await act(async () => { fireEvent.click(screen.getByText('Apply')); });
    await waitFor(() => expect(screen.getByText('error: invalid argument: --parallel')).toBeTruthy());
    expect(screen.getByText('Nothing was changed')).toBeTruthy();
    expect(screen.getByText('1 change waiting.')).toBeTruthy();
  });

  it('closing with changes waiting asks first', async () => {
    await openWindow(RUNNING);
    await act(async () => { fireEvent.click(screen.getByLabelText('Guess ahead')); });
    await act(async () => { fireEvent.click(screen.getByLabelText('Close Engine settings')); });
    expect(screen.getByText('Changes not applied')).toBeTruthy();
    // The line's own Discard is still there underneath; the question's is the later one.
    await act(async () => { fireEvent.click(screen.getAllByText('Discard').at(-1)!); });
    expect(screen.queryByTestId('engine-settings')).toBeNull();
    expect(window.claude.engine.setConfig).not.toHaveBeenCalled();
  });
});

// ROCm reads prompts faster but WRITES replies 24–46% slower than Vulkan on the measured AMD chip, so it is offered as
// a power-user option, not recommended like CUDA. Both tests matter: demoted AND reworded.
describe('T25: which engine builds the card pushes, and which it merely offers', () => {
  afterEach(() => { cleanup(); });

  const ROCM = { backend: 'rocm', label: 'Try ROCm (AMD) — usually slower in real use', state: 'ready' as const };
  const CUDA = { backend: 'cuda', label: 'Switch to CUDA (faster on NVIDIA)', state: 'ready' as const };

  it('ROCm is not in the card body at all — it is in the settings window, under Advanced, which is shut', async () => {
    await openWindow({ ...RUNNING, backendOptions: [ROCM] });
    expect(screen.queryByText(/Optional engine for your AMD chip/)).toBeNull();
    expect(screen.queryByTestId('engine-advanced')).toBeNull();

    await act(async () => { fireEvent.click(screen.getByText('Advanced')); });
    const row = await screen.findByText(/Optional engine for your AMD chip/);
    expect(screen.getByTestId('engine-advanced').contains(row)).toBe(true);
  });

  it('and its words describe the trade, never a speed-up', async () => {
    await renderAdvanced({ ...RUNNING, backendOptions: [ROCM] });
    const words = screen.getByTestId('engine-advanced').textContent ?? '';
    expect(words).toMatch(/Not recommended/);
    expect(words).toMatch(/usually slower than Vulkan/);
    // The claim that was measured false, in either of its spellings.
    expect(words).not.toMatch(/much faster than Vulkan/);
    expect(words).not.toMatch(/faster on AMD/);
  });

  it('CUDA keeps the card body and keeps its recommendation', async () => {
    mountEngine({ ...RUNNING, backendOptions: [CUDA] });
    render(<EngineCard showDetails />);
    // Present on the card itself — this is the prominence ROCm lost.
    await waitFor(() => expect(screen.getByText(/Faster engine for your NVIDIA chip/)).toBeTruthy());
    expect(screen.getByText(/CUDA \(NVIDIA\) is usually much faster than Vulkan/)).toBeTruthy();
    expect(screen.queryByTestId('engine-advanced')).toBeNull();
  });
});
