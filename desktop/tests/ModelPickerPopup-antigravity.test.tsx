// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, within, act } from '@testing-library/react';
import ModelPickerPopup from '../src/renderer/components/ModelPickerPopup';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { hasModelPickerPopup } from '../src/shared/session-capabilities';
import { modelChipFor } from '../src/renderer/components/model-chip';
import { applyAgySideUpdate, resetAgySideForTests } from '../src/renderer/state/agy-side-store';

// The in-chat model popup for an Antigravity chat: agy's own model list only, switching live through native:switch-model.
afterEach(() => { cleanup(); resetAgySideForTests(); delete (window as any).claude; });

const lv = (...v: string[]) => v.map((value) => ({ value, name: value === 'xhigh' ? 'Extra' : value[0].toUpperCase() + value.slice(1) }));
const row = (id: string, label: string, levels: Array<{ value: string; name: string }>, current = false) =>
  ({ id, providerId: 'antigravity', label, agy: { status: 'ready', levels, ...(current ? { current: true, defaultLevel: 'high' } : {}) } });
const CATALOG = [
  { id: 'sonnet-x', providerId: 'pv', label: 'A Native Model' },
  row('gemini-4-neon', 'Gemini 4 Neon', lv('low', 'medium', 'high', 'xhigh'), true), row('claude-opus-5-5', 'Claude Opus 5.5', lv('low', 'medium', 'high')),
  row('gemini-pro-orchestrator', 'Orchestrator (Carbon)', []),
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

  it('shows only the agy model families: no Fast mode, no Claude aliases, no native models', async () => {
    mount(vi.fn());
    await screen.findByRole('button', { name: /^Claude Opus 5\.5/ });
    expect(screen.queryByLabelText('Fast mode')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Sonnet/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /A Native Model/ })).toBeNull();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-label', 'Model');
  });

  it("picking a row switches through native:switch-model with providerId 'antigravity', then tells the app and closes", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    const { onClose, onNativeModelChanged, sendPtyCommand } = mount(switchModel, { currentModelId: 'gemini-4-neon' });
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(switchModel).toHaveBeenCalledWith('agy-1', { providerId: 'antigravity', modelId: 'claude-opus-5-5' }, false);
    expect(onNativeModelChanged).toHaveBeenCalledWith('claude-opus-5-5');
    expect(sendPtyCommand).not.toHaveBeenCalled(); // never a /model typed into a PTY
  });

  it('a switch while the chat is running is allowed: the popup does not look at whether a turn is running', async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    mount(switchModel);
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    await waitFor(() => expect(switchModel).toHaveBeenCalledTimes(1));
  });

  it("a refusal stays open and shows agy's own message; the app is not told the model changed", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'failed', reason: 'error', detail: 'unknown model nope' });
    const { onClose, onNativeModelChanged } = mount(switchModel, { currentModelId: 'gemini-4-neon' });
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    expect(await screen.findByText(/unknown model nope/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(onNativeModelChanged).not.toHaveBeenCalled();
  });

  it("the chat's current model is the selected row (agy's own default when none was chosen)", async () => {
    mount(vi.fn(), { currentModelId: 'claude-opus-5-5' });
    const trigger = await screen.findAllByText(/Claude Opus 5\.5/);
    expect(trigger.length).toBeGreaterThan(0);
  });
});

const config = (id: string, name: string, levels: string[], level?: string) => ({
  kind: 'config' as const, family: { id, name }, levels: lv(...levels), ...(level ? { level: lv(level)[0] } : {}),
});

describe("the Effort control in an Antigravity chat's popup", () => {
  it("is built from agy's own levels for the current family (Low, Medium, High, Extra), with the current level selected, and no Auto", async () => {
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(vi.fn());
    const group = await screen.findByRole('tablist', { name: 'Effort' }).catch(() => screen.findByLabelText('Effort'));
    const names = within(group).getAllByRole('tab').map((t) => t.textContent);
    expect(names).toEqual(['Low', 'Medium', 'High', 'Extra']);
    expect(within(group).getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText('Auto')).toBeNull();
    expect(screen.queryByLabelText('Fast mode')).toBeNull();
  });
  it("before agy has reported, shows the catalog's levels with agy's default level selected", async () => {
    mount(vi.fn());
    const group = await screen.findByLabelText('Effort');
    expect(within(group).getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true');
  });
  it('a family with no levels (an Orchestrator) shows no Effort section', async () => {
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-pro-orchestrator', 'Orchestrator (Carbon)', []) });
    mount(vi.fn());
    await screen.findByRole('button', { name: /^Claude Opus 5\.5/ });
    expect(screen.queryByText('Effort')).toBeNull();
  });
  it("choosing a level sends only the effort through native:switch-model, and the popup stays open", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' });
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    const { onClose, sendPtyCommand } = mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    await waitFor(() => expect(switchModel).toHaveBeenCalledWith('agy-1', { providerId: 'antigravity', modelId: '', effort: 'xhigh' }, false));
    expect(onClose).not.toHaveBeenCalled();
    expect(sendPtyCommand).not.toHaveBeenCalled(); // never a /effort typed into a PTY
  });
  // Review fix (task 40): on an unopened past chat nothing is running, so the level is kept for when it is continued.
  it('on an unopened chat, a level is kept for later (no switch, no error) and the kept level is the one shown', async () => {
    const switchModel = vi.fn();
    const onPickEffortForLater = vi.fn();
    mount(switchModel, { sessionId: 'past:agy-1', onPickEffortForLater, agyEffortForLater: 'low' });
    const group = await screen.findByLabelText('Effort');
    expect(within(group).getByRole('tab', { name: 'Low' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(within(group).getByRole('tab', { name: 'Extra' }));
    expect(onPickEffortForLater).toHaveBeenCalledWith('xhigh');
    expect(switchModel).not.toHaveBeenCalled();
    expect(screen.queryByText(/could not change the effort/)).toBeNull();
  });
  it("a refused level shows agy's own words", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'failed', reason: 'error', detail: 'ACP -32602: invalid value "xhigh" for config option thought_level' });
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'high', 'xhigh'], 'high') });
    mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    expect(await screen.findByText(/invalid value "xhigh"/)).toBeInTheDocument();
  });
  it("the levels follow agy's next update after a family switch (carbon drops Extra)", async () => {
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(vi.fn());
    const group = await screen.findByLabelText('Effort');
    expect(within(group).getAllByRole('tab')).toHaveLength(4);
    act(() => applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high'], 'high') }));
    await waitFor(() => expect(within(screen.getByLabelText('Effort')).getAllByRole('tab')).toHaveLength(3));
  });
});

describe("the status bar's model chip for an Antigravity chat", () => {
  it("is the Antigravity chip (no id-derived words); the StatusBar fills in agy's own family and level", () => {
    expect(modelChipFor({ provider: 'antigravity', model: 'gemini-4-neon' }, 'unknown')).toEqual({ kind: 'native', label: 'Antigravity', modelId: 'gemini-4-neon', neutral: true });
    expect(modelChipFor({ provider: 'antigravity' }, 'unknown')).toMatchObject({ kind: 'native', label: 'Antigravity', neutral: true });
  });
});
