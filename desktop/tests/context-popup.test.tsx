// @vitest-environment jsdom
// context-popup.test.tsx — tests for the StatusBar context chip popup.

import React from 'react';
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ContextPopup from '../src/renderer/components/ContextPopup';

// jsdom does not implement ResizeObserver; stub it so SettingsExplainer's
// useScrollFade hook can mount without throwing.
beforeAll(() => {
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(cleanup);

// The size switch calls the bridge; each test that uses it installs its own answer.
function stubSetContextSize(impl: (...args: unknown[]) => Promise<unknown>) {
  const setContextSize = vi.fn(impl);
  (window as any).claude = { ...(window as any).claude, native: { ...(window as any).claude?.native, setContextSize } };
  return setContextSize;
}

function renderPopup(overrides: Partial<React.ComponentProps<typeof ContextPopup>> = {}) {
  const onClose = vi.fn();
  const onDispatch = vi.fn();
  const defaults: React.ComponentProps<typeof ContextPopup> = {
    open: true,
    onClose,
    sessionId: 'sess-1',
    contextPercent: 38,
    usedTokens: 310_000,
    windowTokens: 500_000,
    provider: 'native',
    contextSize: { kind: 'chosen', mode: 'medium', capped: false },
    onDispatch,
  };
  const props = { ...defaults, ...overrides };
  return { ...render(<ContextPopup {...props} />), onClose, onDispatch };
}

describe('ContextPopup — main view', () => {
  it('shows the percent left inside the ring and the chat\'s size switch', () => {
    renderPopup();
    expect(screen.getByText('Context')).toBeInTheDocument();
    expect(screen.getByText('Session management')).toBeInTheDocument();
    expect(screen.getByLabelText('38% left')).toHaveTextContent('38%');
    const sizes = screen.getByRole('tablist', { name: 'This chat’s context size' });
    expect(Array.from(sizes.querySelectorAll('[role="tab"]')).map((t) => t.textContent)).toEqual(['250k', '500k', '1M']);
    expect(screen.getByRole('tab', { name: '500k' })).toHaveAttribute('aria-selected', 'true');
  });

  it('returns null when open is false', () => {
    const { container } = renderPopup({ open: false });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('calls onClose when the X button is clicked', () => {
    const { onClose } = renderPopup();
    // Each dialog's ✕ still has a DISTINCT accessible name (change 76), but the
    // string is now derived by the shell rather than passed per popup: <Dialog>
    // labels it "Close {title}". Was "Close context panel" when this component
    // hand-rolled its own header.
    fireEvent.click(screen.getByLabelText('Close Context'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when the scrim is clicked', () => {
    const { onClose } = renderPopup();
    // Scrim is the backdrop rendered alongside the dialog. Find by its layer-scrim class.
    const scrim = document.querySelector('.layer-scrim');
    expect(scrim).not.toBeNull();
    fireEvent.click(scrim!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not bubble clicks from inside the panel to the scrim', () => {
    const { onClose } = renderPopup();
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ContextPopup — status bar display switch', () => {
  it('offers Percentage and Count as one shared tab strip, Percentage chosen by default', () => {
    renderPopup();
    const strip = screen.getByRole('tablist', { name: 'Status bar shows' });
    expect(Array.from(strip.querySelectorAll('[role="tab"]')).map((t) => t.textContent)).toEqual(['Percentage', 'Count']);
    expect(screen.getByRole('tab', { name: 'Percentage' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ContextPopup — the chat\'s size', () => {
  it('changes the size at once when the chat fits', async () => {
    const setContextSize = stubSetContextSize(async () => ({ status: 'changed' }));
    renderPopup();
    fireEvent.click(screen.getByRole('tab', { name: '1M' }));
    await waitFor(() => expect(setContextSize).toHaveBeenCalledWith('sess-1', 'long', false));
    expect(screen.queryByText(/Summarize it to fit/)).toBeNull();
  });

  it('asks before shrinking a chat that holds more, and summarizes only on Summarize', async () => {
    const setContextSize = stubSetContextSize(async (_id, _mode, summarize) => (summarize ? { status: 'changed', summarized: true } : { status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(screen.getByRole('tab', { name: '250k' }));
    expect(await screen.findByText('This chat holds 310k, more than 250k. Summarize it to fit?')).toBeInTheDocument();
    expect(setContextSize).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Summarize' }));
    await waitFor(() => expect(setContextSize).toHaveBeenLastCalledWith('sess-1', 'standard', true));
    await waitFor(() => expect(screen.queryByText(/Summarize it to fit/)).toBeNull());
  });

  it('Cancel leaves the size alone', async () => {
    const setContextSize = stubSetContextSize(async () => ({ status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(screen.getByRole('tab', { name: '250k' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/Summarize it to fit/)).toBeNull();
    expect(screen.getByRole('tab', { name: '500k' })).toHaveAttribute('aria-selected', 'true');
    expect(setContextSize).toHaveBeenCalledTimes(1);
  });

  it('says to wait when a reply is running', async () => {
    stubSetContextSize(async (_id, _mode, summarize) => (summarize ? { status: 'failed', reason: 'turn-in-flight' } : { status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(screen.getByRole('tab', { name: '250k' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize' }));
    expect(await screen.findByText('Your assistant is replying. Try again when it finishes.')).toBeInTheDocument();
  });

  it('says when the model holds less than the size picked', () => {
    renderPopup({ windowTokens: 400_000, contextSize: { kind: 'chosen', mode: 'long', capped: true } });
    expect(screen.getByText('This model holds up to 400k, so this chat uses 400k.')).toBeInTheDocument();
  });

  it('shows a Claude Code chat\'s size as Claude Code\'s own, with no switch', () => {
    renderPopup({ provider: 'claude', contextSize: null, windowTokens: 1_000_000 });
    expect(screen.getByText('Set by Claude Code')).toBeInTheDocument();
    expect(screen.getByText('1M')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'This chat’s context size' })).toBeNull();
  });

  it('sends a local model\'s size to Local models', () => {
    const opened = vi.fn();
    window.addEventListener('youcoded:open-model-providers', opened);
    const { onClose } = renderPopup({ contextSize: { kind: 'local' }, windowTokens: 128_000 });
    expect(screen.getByText('Set in Local models')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    window.removeEventListener('youcoded:open-model-providers', opened);
  });
});

describe('ContextPopup — info view', () => {
  it('shows the (i) button in the header of the main view', () => {
    renderPopup();
    expect(screen.getByLabelText('What is this?')).toBeInTheDocument();
  });

  it('swaps to the explainer when (i) is clicked', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText('What is this?'));
    expect(screen.getByText('About Context')).toBeInTheDocument();
    expect(screen.getByText('Size')).toBeInTheDocument();
    expect(screen.queryByText('Session management')).toBeNull();
  });

  // K12 moved the explainer's header onto <Dialog>, so Back and Close are the
  // SHELL's controls now and carry its accessible names — "Back" rather than
  // the explainer's old "Back to settings", and "Close About Context" rather
  // than a bare "Close". Same behavior, different owner.
  it('returns to the main view when Back is clicked', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText('What is this?'));
    fireEvent.click(screen.getByLabelText('Back'));
    expect(screen.getByText('Session management')).toBeInTheDocument();
    expect(screen.queryByText('About Context')).toBeNull();
  });

  it('closes the whole popup when the explainer Close is clicked', () => {
    const { onClose } = renderPopup();
    fireEvent.click(screen.getByLabelText('What is this?'));
    fireEvent.click(screen.getByLabelText('Close About Context'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ContextPopup — actions', () => {
  it('renders the Clear button, named for what it does', () => {
    renderPopup();
    expect(screen.getByRole('button', { name: /Clear and start over/i })).toHaveTextContent('Clear');
  });

  it('dispatches /clear and closes the popup when Clear is clicked', () => {
    const { onDispatch, onClose } = renderPopup();
    fireEvent.click(screen.getByRole('button', { name: /Clear and start over/i }));
    expect(onDispatch).toHaveBeenCalledWith('/clear');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables Clear when sessionId is null', () => {
    renderPopup({ sessionId: null });
    const btn = screen.getByRole('button', { name: /Clear and start over/i });
    expect(btn).toBeDisabled();
  });

  it('renders the Compact split-button', () => {
    renderPopup();
    expect(screen.getByRole('button', { name: /^Compact$/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/Customize compact instructions/i)).toBeInTheDocument();
  });

  it('dispatches /compact and closes when the main Compact button is clicked', () => {
    const { onDispatch, onClose } = renderPopup();
    fireEvent.click(screen.getByRole('button', { name: /^Compact$/i }));
    expect(onDispatch).toHaveBeenCalledWith('/compact');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables both Compact controls when sessionId is null', () => {
    renderPopup({ sessionId: null });
    expect(screen.getByRole('button', { name: /^Compact$/i })).toBeDisabled();
    expect(screen.getByLabelText(/Customize compact instructions/i)).toBeDisabled();
  });

  it('opens the inline editor when the chevron is clicked', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/Customize compact instructions/i));
    expect(screen.getByPlaceholderText(/keep code decisions/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Compact with instructions/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Back$/i })).toBeInTheDocument();
    // The default compact button should no longer be visible in editor mode
    expect(screen.queryByRole('button', { name: /^Compact$/i })).toBeNull();
  });

  it('returns to the default actions view when Back is clicked in editor mode', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/Customize compact instructions/i));
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }));
    expect(screen.getByRole('button', { name: /^Compact$/i })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/keep code decisions/i)).toBeNull();
  });

  it('disables submit while the textarea is empty or whitespace-only', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/Customize compact instructions/i));
    const submit = screen.getByRole('button', { name: /Compact with instructions/i });
    expect(submit).toBeDisabled();
    const textarea = screen.getByPlaceholderText(/keep code decisions/i);
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(submit).toBeDisabled();
    fireEvent.change(textarea, { target: { value: 'keep code' } });
    expect(submit).toBeEnabled();
  });

  it('dispatches /compact <trimmed instructions> and closes on submit', () => {
    const { onDispatch, onClose } = renderPopup();
    fireEvent.click(screen.getByLabelText(/Customize compact instructions/i));
    const textarea = screen.getByPlaceholderText(/keep code decisions/i);
    fireEvent.change(textarea, { target: { value: '   keep architecture decisions  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Compact with instructions/i }));
    expect(onDispatch).toHaveBeenCalledWith('/compact keep architecture decisions');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ContextPopup — Claude Code\'s auto-compact size', () => {
  const AUTO = { size: 400_000, modelWindow: 1_000_000, enabled: true };
  const cc = (over: Partial<React.ComponentProps<typeof ContextPopup>> = {}) =>
    renderPopup({ provider: 'claude', contextSize: null, usedTokens: 192_736, windowTokens: 400_000, contextPercent: 52, autoCompact: AUTO, ...over });
  const tabs = () => screen.queryByRole('tablist', { name: 'Auto-compact at' })?.querySelectorAll('[role="tab"]');
  const names = () => Array.from(tabs() ?? []).map((t) => t.textContent);
  const sendInput = vi.fn();
  function stubControl(answer: object) {
    const control = vi.fn(async () => answer);
    (window as any).claude = { ...(window as any).claude, session: { control, sendInput } };
    return control;
  }

  it('offers 200k, 400k and 1M with the real setting picked', () => {
    cc();
    expect(names()).toEqual(['200k', '400k', '1M']);
    expect(screen.getByRole('tab', { name: '400k' })).toHaveAttribute('aria-selected', 'true');
  });
  it('a size set elsewhere is shown too', () => {
    cc({ autoCompact: { ...AUTO, size: 600_000 } });
    expect(names()).toEqual(['200k', '400k', '600k', '1M']);
    expect(screen.getByRole('tab', { name: '600k' })).toHaveAttribute('aria-selected', 'true');
  });
  it('sizes the model cannot hold are not offered', () => {
    cc({ autoCompact: { size: 200_000, modelWindow: 500_000, enabled: true }, usedTokens: 10_000 });
    expect(names()).toEqual(['200k', '400k']);
  });
  it.each([
    [{ ...AUTO, size: 1_000_000, enabled: false }, 'Auto-compact is off in Claude Code'],
    [{ ...AUTO, fixed: true as const }, 'Set on this computer, outside the app'],
  ])('no switch when it cannot be changed here', (autoCompact, note) => {
    cc({ autoCompact });
    expect(tabs()).toBeUndefined();
    expect(screen.getByText(note)).toBeInTheDocument();
  });
  // WHY: auto-compact is Claude Code's own setting; an Antigravity chat decides its window itself, and keeps saying so even if a value reached it.
  it('an Antigravity chat shows no auto-compact switch and says Antigravity sets its size', () => {
    cc({ provider: 'antigravity', autoCompact: { ...AUTO, enabled: false } });
    expect(tabs()).toBeUndefined();
    expect(screen.getByText('Set by Antigravity')).toBeInTheDocument();
    expect(screen.queryByText('Auto-compact is off in Claude Code')).toBeNull();
  });
  it('asks Claude Code for the size at once when the chat fits it', async () => {
    const control = stubControl({ status: 'accepted', requestId: 'r' });
    cc();
    fireEvent.click(screen.getByRole('tab', { name: '1M' }));
    await waitFor(() => expect(control).toHaveBeenCalledWith('sess-1', { kind: 'command', command: 'autocompact', args: '1000000' }));
    expect(screen.getByRole('tab', { name: '1M' })).toHaveAttribute('aria-selected', 'true');
  });
  it('asks first when the chat is already past the size, and Cancel changes nothing', async () => {
    const control = stubControl({ status: 'accepted', requestId: 'r' });
    cc();
    fireEvent.click(screen.getByRole('tab', { name: '200k' }));
    expect(screen.getByText(/This chat holds 193k/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(control).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: '400k' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: '200k' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use 200k' }));
    await waitFor(() => expect(control).toHaveBeenCalledTimes(1));
  });
  it.each([
    [{ status: 'rejected', message: 'turn-in-flight' }, /Try again when it finishes/],
    [{ status: 'rejected', message: 'x' }, /did not change/],
    [{ status: 'unknown', message: 'x' }, /Couldn’t tell/],
  ])('a refusal goes back to the real size and says so', async (answer, words) => {
    stubControl(answer);
    cc();
    fireEvent.click(screen.getByRole('tab', { name: '1M' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '400k' })).toHaveAttribute('aria-selected', 'true');
  });
  it('types the command when this chat has no direct channel', async () => {
    stubControl({ status: 'unavailable' });
    cc();
    fireEvent.click(screen.getByRole('tab', { name: '1M' }));
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith('sess-1', '/autocompact 1000000\r'));
  });
});
