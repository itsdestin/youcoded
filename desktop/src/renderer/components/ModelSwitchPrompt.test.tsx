// @vitest-environment jsdom
// U11 — the "This chat is too long for [model]" popup, driven through the REAL
// model picker (ModelPickerPopup → shared ModelPicker row → switchModel IPC).
// Contract rows R2/R3: a model that fits switches directly; an overfull chat
// asks, summarizing on the current model and switching only if that works;
// X or Esc leaves the chat and model unchanged.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react';
import ModelPickerPopup from './ModelPickerPopup';
import { EscCloseProvider } from '../hooks/use-esc-close';
import { switchFailureMessage } from './ModelSwitchPrompt';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../../shared/capabilities';

const CATALOG = [
  { id: 'big-model', providerId: 'cloud', label: 'Big Model' },
  { id: 'small-model', providerId: 'cloud', label: 'Small Model' },
];

function bridge(switchModel: ReturnType<typeof vi.fn>) {
  const interrupt = vi.fn();
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES, // the computer's window: native models can run here
    providers: {
      list: vi.fn().mockResolvedValue([{ id: 'cloud', type: 'openrouter', label: 'Cloud', ready: true }]),
      catalog: vi.fn().mockResolvedValue(CATALOG),
    },
    native: { sessionsList: vi.fn().mockResolvedValue([]), switchModel, interrupt },
    models: { onDownloadProgress: () => () => {} },
  };
  return { interrupt };
}

function renderPicker() {
  const onClose = vi.fn();
  const onNativeModelChanged = vi.fn();
  const onNativeSummaryPending = vi.fn();
  const el = (sessionId: string) => (
    <EscCloseProvider>
      <ModelPickerPopup open onClose={onClose} sessionId={sessionId} currentModel={null} onSelectModel={() => {}}
        provider="native" currentModelId="big-model" onNativeModelChanged={onNativeModelChanged}
        onNativeSummaryPending={onNativeSummaryPending} sendPtyCommand={() => true} />
    </EscCloseProvider>
  );
  const { rerender } = render(el('s1'));
  // The person moves to another chat: the same mounted popup now belongs to it, as in the app.
  const moveTo = (sessionId: string) => rerender(el(sessionId));
  return { onClose, onNativeModelChanged, onNativeSummaryPending, moveTo };
}

// The picker opens on favourites; search reaches the whole catalogue.
const pickSmall = async () => {
  fireEvent.change(await screen.findByPlaceholderText(/Search/i), { target: { value: 'Small' } });
  fireEvent.click(await screen.findByText(/Small Model/));
};

describe('model switch popup (U11)', () => {
  beforeEach(() => { try { window.localStorage?.clear(); } catch { /* no storage in this env */ } });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('a model that fits switches directly — no popup', async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    bridge(switchModel);
    const { onClose, onNativeModelChanged } = renderPicker();
    await pickSmall();
    await waitFor(() => expect(onNativeModelChanged).toHaveBeenCalledWith('small-model', 's1'));
    expect(onClose).toHaveBeenCalled();
    expect(switchModel).toHaveBeenCalledWith('s1', { providerId: 'cloud', modelId: 'small-model' }, false);
    expect(screen.queryByText(/too long for/)).toBeNull();
  });

  it('an overfull chat asks first, with the approved sentence, and changes nothing', async () => {
    bridge(vi.fn().mockResolvedValue({ status: 'needs-summary' }));
    const { onClose, onNativeModelChanged, onNativeSummaryPending } = renderPicker();
    await pickSmall();
    const dialog = await screen.findByRole('dialog', { name: 'Switch model' });
    expect(dialog).toHaveTextContent('This chat is too long for Small Model. Big Model can summarize older messages first.');
    expect(screen.getByRole('button', { name: 'Summarize and switch' })).toBeEnabled();
    expect(onNativeModelChanged).not.toHaveBeenCalled();
    expect(onNativeSummaryPending).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Esc closes only the question; the picker and model stay', async () => {
    bridge(vi.fn().mockResolvedValue({ status: 'needs-summary' }));
    const { onClose, onNativeModelChanged } = renderPicker();
    await pickSmall();
    await screen.findByRole('dialog', { name: 'Switch model' });
    // WHY (diagnosed 2026-09-26, was flaky under load — see
    // .claude/rules/test-suite-hygiene.md "Before calling a failure flake"):
    // `findByRole` resolves as soon as ITS OWN MutationObserver microtask sees
    // the dialog's DOM commit; ModelSwitchPrompt's `useEscClose(open, onClose)`
    // registers on the escape stack in a SEPARATE passive effect, which React
    // schedules as its own (macro)task and can still be pending at that exact
    // instant. Firing Escape in that gap hits whatever was PREVIOUSLY on top of
    // the stack (the picker's own onClose) instead of the just-opened dialog's
    // — reproduced directly (600/600 failures under 30-way CPU contention with
    // no flush; 0/600 with it) by looping this exact body in isolation. `act()`
    // with no work of its own still drains React's pending passive-effect queue
    // before resolving, so this is a real signal (registration done), not a
    // guessed delay — raising the `waitFor` timeout below would only make the
    // race statistically rarer, never close it.
    await act(async () => {});
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(onNativeModelChanged).not.toHaveBeenCalled();
    // The model list is open again underneath, not folded into an empty box.
    expect(await screen.findByPlaceholderText(/Search/i)).toBeInTheDocument();
  });

  it('X closes the question too', async () => {
    bridge(vi.fn().mockResolvedValue({ status: 'needs-summary' }));
    const { onNativeModelChanged } = renderPicker();
    await pickSmall();
    await screen.findByRole('dialog', { name: 'Switch model' });
    fireEvent.click(screen.getByRole('button', { name: 'Close Switch model' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull());
    expect(onNativeModelChanged).not.toHaveBeenCalled();
  });

  it('Summarize and switch → summary card, then the switch; its marker ends the card', async () => {
    const switchModel = vi.fn()
      .mockResolvedValueOnce({ status: 'needs-summary' })
      .mockResolvedValueOnce({ status: 'switched', summarized: true });
    bridge(switchModel);
    const { onClose, onNativeModelChanged, onNativeSummaryPending } = renderPicker();
    await pickSmall();
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize and switch' }));
    await waitFor(() => expect(onNativeModelChanged).toHaveBeenCalledWith('small-model', 's1'));
    expect(switchModel).toHaveBeenLastCalledWith('s1', { providerId: 'cloud', modelId: 'small-model' }, true);
    const operationId = onNativeSummaryPending.mock.calls[0]?.[2];
    expect(operationId).toEqual(expect.any(String));
    expect(onNativeSummaryPending.mock.calls).toEqual([['s1', true, operationId], ['s1', false, operationId]]);
    expect(onClose).toHaveBeenCalled();
  });

  it('a failed summary stays on the current model, says so, and drops the card', async () => {
    bridge(vi.fn()
      .mockResolvedValueOnce({ status: 'needs-summary' })
      .mockResolvedValueOnce({ status: 'failed', reason: 'cannot-fit' }));
    const { onClose, onNativeModelChanged, onNativeSummaryPending } = renderPicker();
    await pickSmall();
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize and switch' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Even after a summary, the most recent messages are too long for Small Model. Still using Big Model.');
    expect(onNativeSummaryPending.mock.calls).toEqual([['s1', true, expect.stringMatching(/^compact-switch-/)], ['s1', false, onNativeSummaryPending.mock.calls[0]?.[2]]]);
    expect(onNativeModelChanged).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closing while summarizing stops the summary and stays', async () => {
    let finish!: (v: unknown) => void;
    const switchModel = vi.fn()
      .mockResolvedValueOnce({ status: 'needs-summary' })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { interrupt } = bridge(switchModel);
    const { onNativeModelChanged, onNativeSummaryPending } = renderPicker();
    await pickSmall();
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize and switch' }));
    expect(await screen.findByRole('button', { name: 'Summarizing…' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Close to stop and stay on Big Model.');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(interrupt).toHaveBeenCalledWith('s1');
    finish({ status: 'failed', reason: 'interrupted' });
    await waitFor(() => expect(onNativeSummaryPending.mock.calls).toEqual([['s1', true, expect.stringMatching(/^compact-switch-/)], ['s1', false, onNativeSummaryPending.mock.calls[0]?.[2]]]));
    expect(onNativeModelChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
  });
});

describe('a late answer after the person moved to another chat', () => {
  beforeEach(() => { try { window.localStorage?.clear(); } catch { /* no storage in this env */ } });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  const pending = () => {
    let answer!: (v: unknown) => void;
    return { promise: new Promise((resolve) => { answer = resolve; }), answer: (v: unknown) => answer(v) };
  };

  it('a late failure neither shows under, nor closes, the other chat’s popup', async () => {
    const late = pending();
    bridge(vi.fn().mockReturnValueOnce(late.promise));
    const { onClose, onNativeModelChanged, moveTo } = renderPicker();
    await pickSmall();
    moveTo('s2');
    await act(async () => { late.answer({ status: 'failed', reason: 'error', detail: 'refused for s1' }); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onNativeModelChanged).not.toHaveBeenCalled();
  });

  it('a late "summarize first?" question is not asked under the other chat’s popup', async () => {
    const late = pending();
    bridge(vi.fn().mockReturnValueOnce(late.promise));
    const { onClose, moveTo } = renderPicker();
    await pickSmall();
    moveTo('s2');
    await act(async () => { late.answer({ status: 'needs-summary' }); });
    expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a late success is reported for the chat it was made in, and leaves the other chat’s popup open', async () => {
    const late = pending();
    bridge(vi.fn().mockReturnValueOnce(late.promise));
    const { onClose, onNativeModelChanged, moveTo } = renderPicker();
    await pickSmall();
    moveTo('s2');
    await act(async () => { late.answer({ status: 'switched' }); });
    expect(onNativeModelChanged).toHaveBeenCalledWith('small-model', 's1');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a "summarize first?" question already on screen leaves with its chat, whether asked or summarizing', async () => {
    for (const summarizing of [false, true]) {
      const late = pending();
      bridge(vi.fn().mockResolvedValueOnce({ status: 'needs-summary' }).mockReturnValueOnce(late.promise));
      const { onClose, moveTo } = renderPicker();
      await pickSmall();
      expect(await screen.findByRole('dialog', { name: 'Switch model' })).toBeInTheDocument();
      if (summarizing) fireEvent.click(screen.getByRole('button', { name: 'Summarize and switch' }));
      moveTo('s2');
      expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
      await act(async () => { late.answer({ status: 'failed', reason: 'cannot-fit' }); });
      expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('an error line from one chat does not stay under the next chat', async () => {
    bridge(vi.fn().mockResolvedValueOnce({ status: 'failed', reason: 'error', detail: 'nope' }));
    const { moveTo } = renderPicker();
    await pickSmall();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    moveTo('s2');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Summarize and switch: a late failure or success after moving neither shows its sentence nor closes the popup', async () => {
    for (const ending of [{ status: 'failed', reason: 'cannot-fit' }, { status: 'switched', summarized: true }]) {
      const late = pending();
      bridge(vi.fn().mockResolvedValueOnce({ status: 'needs-summary' }).mockReturnValueOnce(late.promise));
      const { onClose, onNativeModelChanged, moveTo } = renderPicker();
      await pickSmall();
      fireEvent.click(await screen.findByRole('button', { name: 'Summarize and switch' }));
      moveTo('s2');
      await act(async () => { late.answer(ending); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('dialog', { name: 'Switch model' })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      if (ending.status === 'switched') expect(onNativeModelChanged).toHaveBeenCalledWith('small-model', 's1');
      cleanup();
    }
  });
});

describe('switchFailureMessage', () => {
  it('every refusal says the model did not change (except a session that is gone)', () => {
    for (const reason of ['turn-in-flight', 'summary-failed', 'cannot-fit', 'too-small', 'nothing-to-compact', 'error', 'mystery']) {
      expect(switchFailureMessage(reason, 'Big', 'Small')).toContain('Still using Big.');
    }
  });
});

describe('model switch popup on a phone watching a native conversation', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  it('still lists the native models: the computer runs the conversation and does the switch', async () => {
    bridge(vi.fn());
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    renderPicker();
    fireEvent.change(await screen.findByPlaceholderText(/Search/i), { target: { value: 'Small' } });
    expect(await screen.findByText(/Small Model/)).toBeTruthy();
  });
});
