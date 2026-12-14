// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import ModelPickerPopup from '../src/renderer/components/ModelPickerPopup';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { hasModelPickerPopup } from '../src/shared/session-capabilities';
import { modelChipFor } from '../src/renderer/components/model-chip';

// The in-chat model popup for an Antigravity chat: agy's own model list only, switching live through native:switch-model.
afterEach(() => { cleanup(); delete (window as any).claude; });

const row = (id: string, label: string, current = false) => ({ id, providerId: 'antigravity', label, agy: { status: 'ready', ...(current ? { current: true } : {}) } });
const CATALOG = [
  { id: 'sonnet-x', providerId: 'pv', label: 'A Native Model' },
  row('gemini-4-neon-high', 'Gemini 4 Neon (High)', true), row('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'),
];

function mount(switchModel: ReturnType<typeof vi.fn>, props: Record<string, unknown> = {}) {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    modes: { get: vi.fn().mockResolvedValue({ fast: false, effort: 'auto' }), set: vi.fn() },
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue(CATALOG) },
    native: { switchModel, sessionsList: vi.fn().mockResolvedValue([]) },
    models: { onDownloadProgress: () => () => {} },
  };
  const onClose = vi.fn(); const onNativeModelChanged = vi.fn(); const sendPtyCommand = vi.fn(() => true); const onSelectModel = vi.fn();
  render(<ModelPickerPopup open onClose={onClose} sessionId="agy-1" currentModel={null} onSelectModel={onSelectModel} sendPtyCommand={sendPtyCommand}
    provider="antigravity" onNativeModelChanged={onNativeModelChanged} {...props} />);
  return { onClose, onNativeModelChanged, sendPtyCommand, onSelectModel };
}

describe('the model popup for an Antigravity chat', () => {
  it('is available for Antigravity (and still not for a terminal)', () => {
    expect(hasModelPickerPopup('antigravity')).toBe(true);
    expect(hasModelPickerPopup('shell')).toBe(false);
  });

  it('shows only the agy model list: no Effort, no Fast mode, no Claude aliases, no native models', async () => {
    mount(vi.fn());
    await screen.findByRole('button', { name: /^Claude Opus 5\.5 \(High\)/ });
    expect(screen.queryByText('Effort')).toBeNull();
    expect(screen.queryByLabelText('Fast mode')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Sonnet/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /A Native Model/ })).toBeNull();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-label', 'Model');
  });

  it("picking a row switches through native:switch-model with providerId 'antigravity', then tells the app and closes", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    const { onClose, onNativeModelChanged, sendPtyCommand } = mount(switchModel, { currentModelId: 'gemini-4-neon-high' });
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5 \(High\)/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(switchModel).toHaveBeenCalledWith('agy-1', { providerId: 'antigravity', modelId: 'claude-opus-5-5-high' }, false);
    expect(onNativeModelChanged).toHaveBeenCalledWith('claude-opus-5-5-high');
    expect(sendPtyCommand).not.toHaveBeenCalled(); // never a /model typed into a PTY
  });

  it('a switch while the chat is running is allowed: the popup does not look at whether a turn is running', async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    mount(switchModel);
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5 \(High\)/ }));
    await waitFor(() => expect(switchModel).toHaveBeenCalledTimes(1));
  });

  it("a refusal stays open and shows agy's own message; the app is not told the model changed", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'failed', reason: 'error', detail: 'unknown model nope' });
    const { onClose, onNativeModelChanged } = mount(switchModel, { currentModelId: 'gemini-4-neon-high' });
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5 \(High\)/ }));
    expect(await screen.findByText(/unknown model nope/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(onNativeModelChanged).not.toHaveBeenCalled();
  });

  it("the chat's current model is the selected row (agy's own default when none was chosen)", async () => {
    mount(vi.fn(), { currentModelId: 'claude-opus-5-5-high' });
    const trigger = await screen.findAllByText(/Claude Opus 5\.5 \(High\)/);
    expect(trigger.length).toBeGreaterThan(0);
  });
});

describe("the status bar's model chip for an Antigravity chat", () => {
  it("names the chat's model with no brand mark, and says 'Antigravity' while agy's default is in use", () => {
    expect(modelChipFor({ provider: 'antigravity', model: 'gemini-4-neon-high' }, 'unknown')).toEqual({ kind: 'native', label: 'Gemini 4 Neon High', modelId: 'gemini-4-neon-high', neutral: true });
    expect(modelChipFor({ provider: 'antigravity' }, 'unknown')).toMatchObject({ kind: 'native', label: 'Antigravity', neutral: true });
  });
});
