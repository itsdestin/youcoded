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
  // WHY (card #342): the ring shows how much room is left; the chat's own size is a switch of three
  // choices with exactly one chosen. No test pins the words around them.
  it('shows the percent left and a three-way size switch with the chat\'s size chosen', () => {
    renderPopup();
    expect(screen.getByText('38%')).toBeInTheDocument();
    const sizes = screen.getByRole('tablist', { name: /context size/i });
    const tabs = Array.from(sizes.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
  });

  it('returns null when open is false', () => {
    const { container } = renderPopup({ open: false });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('calls onClose when the X button is clicked', () => {
    const { onClose } = renderPopup();
    // <Dialog> labels its ✕ "Close {title}".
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
    const strip = screen.getByRole('tablist', { name: /status bar/i });
    expect(strip.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: 'Percentage' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ContextPopup — the chat\'s size', () => {
  const tab = (name: string) => screen.getByRole('tab', { name });
  // The question that appears when the chat holds more than the smaller size: its two buttons.
  const askButtons = () => ({ summarize: screen.queryByRole('button', { name: 'Summarize to fit' }), cancel: screen.queryByRole('button', { name: 'Cancel' }) });

  it('changes the size at once when the chat fits', async () => {
    const setContextSize = stubSetContextSize(async () => ({ status: 'changed' }));
    renderPopup();
    fireEvent.click(tab('1M'));
    await waitFor(() => expect(setContextSize).toHaveBeenCalledWith('sess-1', 'long', false));
    expect(askButtons().summarize).toBeNull();
  });

  it('asks before shrinking a chat that holds more, and summarizes only on Summarize', async () => {
    const setContextSize = stubSetContextSize(async (_id, _mode, summarize) => (summarize ? { status: 'changed', summarized: true } : { status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(tab('250k'));
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize to fit' }));
    expect(setContextSize).toHaveBeenCalledTimes(2); // the first call only asked; nothing was summarized until the click
    expect(setContextSize).toHaveBeenLastCalledWith('sess-1', 'standard', true);
    await waitFor(() => expect(askButtons().summarize).toBeNull());
  });

  it('Cancel leaves the size alone', async () => {
    const setContextSize = stubSetContextSize(async () => ({ status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(tab('250k'));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(askButtons().summarize).toBeNull();
    expect(tab('500k')).toHaveAttribute('aria-selected', 'true');
    expect(setContextSize).toHaveBeenCalledTimes(1);
  });

  it('reports a refusal when a reply is running, with the size unchanged', async () => {
    stubSetContextSize(async (_id, _mode, summarize) => (summarize ? { status: 'failed', reason: 'turn-in-flight' } : { status: 'needs-summary' }));
    renderPopup();
    fireEvent.click(tab('250k'));
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize to fit' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(tab('500k')).toHaveAttribute('aria-selected', 'true');
  });

  it('tells the person when the model holds less than the size they picked', () => {
    const { container } = renderPopup({ windowTokens: 400_000, contextSize: { kind: 'chosen', mode: 'long', capped: true } });
    expect(container.ownerDocument.body.textContent).toContain('400k');
  });

  it('shows a Claude Code chat\'s size as Claude Code\'s own, with no switch', () => {
    renderPopup({ provider: 'claude', contextSize: null, windowTokens: 1_000_000 });
    expect(screen.getByText('1M')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: /context size/i })).toBeNull();
  });

  it('sends a local model\'s size to Local models', () => {
    const opened = vi.fn();
    window.addEventListener('youcoded:open-model-providers', opened);
    const { onClose } = renderPopup({ contextSize: { kind: 'local' }, windowTokens: 128_000 });
    expect(screen.queryByRole('tablist', { name: /context size/i })).toBeNull();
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

  // Back and Close are <Dialog>'s own controls and carry its accessible names.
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

  it('dispatches /compact and closes when the main Compact button is clicked', () => {
    const { onDispatch, onClose } = renderPopup();
    fireEvent.click(screen.getByRole('button', { name: /^Summarize$/i }));
    expect(onDispatch).toHaveBeenCalledWith('/compact');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables both Compact controls when sessionId is null', () => {
    renderPopup({ sessionId: null });
    expect(screen.getByRole('button', { name: /^Summarize$/i })).toBeDisabled();
    expect(screen.getByLabelText(/summary keeps/i)).toBeDisabled();
  });

  it('opens the inline editor when the chevron is clicked', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/summary keeps/i));
    expect(screen.getByPlaceholderText(/keep code decisions/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Summarize with instructions/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Back$/i })).toBeInTheDocument();
    // The default compact button should no longer be visible in editor mode
    expect(screen.queryByRole('button', { name: /^Summarize$/i })).toBeNull();
  });

  it('returns to the default actions view when Back is clicked in editor mode', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/summary keeps/i));
    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }));
    expect(screen.getByRole('button', { name: /^Summarize$/i })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/keep code decisions/i)).toBeNull();
  });

  it('disables submit while the textarea is empty or whitespace-only', () => {
    renderPopup();
    fireEvent.click(screen.getByLabelText(/summary keeps/i));
    const submit = screen.getByRole('button', { name: /Summarize with instructions/i });
    expect(submit).toBeDisabled();
    const textarea = screen.getByPlaceholderText(/keep code decisions/i);
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(submit).toBeDisabled();
    fireEvent.change(textarea, { target: { value: 'keep code' } });
    expect(submit).toBeEnabled();
  });

  it('dispatches /compact <trimmed instructions> and closes on submit', () => {
    const { onDispatch, onClose } = renderPopup();
    fireEvent.click(screen.getByLabelText(/summary keeps/i));
    const textarea = screen.getByPlaceholderText(/keep code decisions/i);
    fireEvent.change(textarea, { target: { value: '   keep architecture decisions  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Summarize with instructions/i }));
    expect(onDispatch).toHaveBeenCalledWith('/compact keep architecture decisions');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ContextPopup — Claude Code\'s auto-compact size', () => {
  const AUTO = { size: 400_000, modelWindow: 1_000_000, enabled: true };
  const cc = (over: Partial<React.ComponentProps<typeof ContextPopup>> = {}) =>
    renderPopup({ provider: 'claude', contextSize: null, usedTokens: 192_736, windowTokens: 400_000, contextPercent: 52, autoCompact: AUTO, ...over });
  const tabs = () => screen.queryByRole('tablist', { name: 'Summarize automatically at' })?.querySelectorAll('[role="tab"]');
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
    [{ ...AUTO, size: 1_000_000, enabled: false }, 'Automatic summarizing is off in Claude Code'],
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
    expect(screen.queryByText('Automatic summarizing is off in Claude Code')).toBeNull();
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
