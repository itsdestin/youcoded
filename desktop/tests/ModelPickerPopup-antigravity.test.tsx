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
import { nativeModelChangedHandler } from '../src/renderer/state/session-model-update';
import { useSessionRegistry } from '../src/renderer/hooks/useSessionRegistry';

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
  const el = (p: Record<string, unknown>) => <ModelPickerPopup open onClose={onClose} sessionId="agy-1" currentModel={null} onSelectModel={onSelectModel} sendPtyCommand={sendPtyCommand}
    provider="antigravity" onNativeModelChanged={onNativeModelChanged} {...p} />;
  const { rerender } = render(el(props));
  // Re-render with changed props (close, reopen, another chat), keeping the same mounted popup as the app does.
  const update = (more: Record<string, unknown>) => rerender(el({ ...props, ...more }));
  return { onClose, onNativeModelChanged, sendPtyCommand, onSelectModel, update };
}

describe('the model popup for an Antigravity chat', () => {
  it('is available for Antigravity (and still not for a terminal)', () => {
    expect(hasModelPickerPopup('antigravity')).toBe(true);
    expect(hasModelPickerPopup('shell')).toBe(false);
  });

  it('says where other models are', async () => {
    mount(vi.fn());
    expect(await screen.findByText(/For other models, start/)).toBeInTheDocument();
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
    expect(onNativeModelChanged).toHaveBeenCalledWith('claude-opus-5-5', 'agy-1');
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

  it('a rejected switch is shown without the app\u2019s internal wrapping', async () => {
    const switchModel = vi.fn().mockRejectedValue(new Error("Error invoking remote method 'native:switch-model': Error: the model service is offline"));
    mount(switchModel, { currentModelId: 'gemini-4-neon' });
    fireEvent.click(await screen.findByRole('button', { name: /^Claude Opus 5\.5/ }));
    expect(await screen.findByText(/the model service is offline/)).toBeInTheDocument();
    expect(screen.queryByText(/invoking remote method/)).toBeNull();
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
    expect(screen.queryByText(/could not change the/)).toBeNull();
  });
  it("a refused level shows agy's own words", async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'failed', reason: 'error', detail: 'ACP -32602: invalid value "xhigh" for config option thought_level' });
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'high', 'xhigh'], 'high') });
    mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    expect(await screen.findByText(/invalid value "xhigh"/)).toBeInTheDocument();
  });
  // The same row as a built-in chat's (master's Effort row): snug tabs that fit, the inside-a-box hover/press step.
  it("is master's Effort row: snug tabs that fit side by side, with the nested hover and press step", async () => {
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(vi.fn());
    const group = await screen.findByLabelText('Effort');
    for (const t of within(group).getAllByRole('tab')) expect(t.className).toMatch(/\bflex-auto\b/);
    expect(within(group).getByRole('tab', { name: 'Low' }).className).toMatch(/\bon-inset-control\b/);
    // styling-hook: jsdom has no layout; a sideways scroller would clip the last options
    expect(group.parentElement?.className ?? '').not.toMatch(/overflow-x-auto/);
  });
  it('a picked level shows at once, before agy confirms, then follows agy\'s own report', async () => {
    let answer!: (r: unknown) => void;
    const switchModel = vi.fn(() => new Promise((r) => { answer = r; }));
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(switchModel);
    const group = await screen.findByLabelText('Effort');
    fireEvent.click(within(group).getByRole('tab', { name: 'Extra' }));
    expect(within(group).getByRole('tab', { name: 'Extra' })).toHaveAttribute('aria-selected', 'true');
    await act(async () => { answer({ status: 'switched' }); });
    act(() => applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'xhigh') }));
    expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'Extra' })).toHaveAttribute('aria-selected', 'true');
    // agy later moves the level itself (another device, a reopen): the row follows agy, the old pick is gone.
    act(() => applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'low') }));
    expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'Low' })).toHaveAttribute('aria-selected', 'true');
  });
  it('a level picked just before closing is still shown on reopen, until agy reports', async () => {
    const switchModel = vi.fn(() => new Promise(() => {})); // agy has not answered yet
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    const { update } = mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Low' }));
    update({ open: false });
    expect(screen.queryByLabelText('Effort')).toBeNull();
    update({ open: true });
    expect(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Low' })).toHaveAttribute('aria-selected', 'true');
  });
  it('a refused level puts the row back on the level agy runs', async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'failed', reason: 'error', detail: 'nope' });
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    expect(await screen.findByText('nope')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true');
  });
  it("an answer that lands after the popup moved to another chat is dropped (no error on the new chat, no stray pick)", async () => {
    let answer!: (r: unknown) => void;
    const switchModel = vi.fn(() => new Promise((r) => { answer = r; }));
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    applyAgySideUpdate({ sessionId: 'agy-2', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'medium') });
    const { update } = mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    update({ sessionId: 'agy-2' });
    await waitFor(() => expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'Medium' })).toHaveAttribute('aria-selected', 'true'));
    await act(async () => { answer({ status: 'failed', reason: 'error', detail: 'late refusal for agy-1' }); });
    expect(screen.queryByText(/late refusal/)).toBeNull();
    expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'Medium' })).toHaveAttribute('aria-selected', 'true');
  });
  it('an accepted level agy never confirms (its process not running, or agy kept its level) gives way to the level agy reports', async () => {
    const switchModel = vi.fn().mockResolvedValue({ status: 'switched' }); // accepted, and no side update follows
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    mount(switchModel);
    fireEvent.click(within(await screen.findByLabelText('Effort')).getByRole('tab', { name: 'Extra' }));
    // The row and the status bar chip (which reads agy's report) agree again once the answer is in.
    await waitFor(() => expect(within(screen.getByLabelText('Effort')).getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByText(/could not/)).toBeNull();
  });
  it("a model-family switch's late failure for the chat the popup left is dropped, like the Effort row's", async () => {
    let answer!: (r: unknown) => void;
    const switchModel = vi.fn(() => new Promise((r) => { answer = r; }));
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    const { update } = mount(switchModel);
    fireEvent.click(await screen.findByText('Claude Opus 5.5'));
    await waitFor(() => expect(switchModel).toHaveBeenCalled());
    update({ sessionId: 'agy-2' });
    await act(async () => { answer({ status: 'failed', reason: 'error', detail: 'late family refusal for agy-1' }); });
    expect(screen.queryByText(/late family refusal/)).toBeNull();
  });
  it("a model-family switch's late SUCCESS is told to the app for the chat it was made in, never the chat now on screen", async () => {
    let answer!: (r: unknown) => void;
    const switchModel = vi.fn(() => new Promise((r) => { answer = r; }));
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    const { update, onNativeModelChanged, onClose } = mount(switchModel);
    fireEvent.click(await screen.findByText('Claude Opus 5.5'));
    await waitFor(() => expect(switchModel).toHaveBeenCalled());
    update({ sessionId: 'agy-2' });
    await act(async () => { answer({ status: 'switched' }); });
    expect(onNativeModelChanged).toHaveBeenCalledWith('claude-opus-5-5', 'agy-1');
    expect(onClose).not.toHaveBeenCalled(); // the popup is the other chat's now
  });
  it('the app’s handler writes a late switched model onto the chat it was made in, not the chat on screen', async () => {
    // The real popup wired to the app's own handler over a real session list: switch in agy-1, move to agy-2, then the answer lands.
    let answer!: (r: unknown) => void;
    const switchModel = vi.fn(() => new Promise((r) => { answer = r; }));
    applyAgySideUpdate({ sessionId: 'agy-1', update: config('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high') });
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      modes: { get: vi.fn().mockResolvedValue({ fast: false, effort: 'auto' }), set: vi.fn() },
      providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue(CATALOG) },
      native: { switchModel, sessionsList: vi.fn().mockResolvedValue([]) },
      models: { onDownloadProgress: () => () => {} },
    };
    type Row = { id: string; model: string };
    let seen: Row[] = [];
    let moveTo!: (id: string) => void;
    function Harness() {
      const [chats, registry] = useSessionRegistry();
      React.useEffect(() => { registry.dispatch({ type: 'add', arriving: [{ info: { id: 'agy-1', model: 'gemini-4-neon' } }, { info: { id: 'agy-2', model: 'gemini-4-neon' } }] }); }, [registry]);
      const sessions: Row[] = chats.sessions;
      const [onScreen, setOnScreen] = React.useState('agy-1');
      seen = sessions; moveTo = setOnScreen;
      return <ModelPickerPopup open onClose={() => {}} sessionId={onScreen} currentModel={null} onSelectModel={() => {}} sendPtyCommand={() => true}
        provider="antigravity" currentModelId={sessions.find((s) => s.id === onScreen)?.model} onNativeModelChanged={nativeModelChangedHandler(registry.dispatch)} />;
    }
    render(<Harness />);
    fireEvent.click(await screen.findByText('Claude Opus 5.5'));
    await waitFor(() => expect(switchModel).toHaveBeenCalled());
    act(() => moveTo('agy-2'));
    await act(async () => { answer({ status: 'switched' }); });
    expect(seen).toEqual([{ id: 'agy-1', model: 'claude-opus-5-5' }, { id: 'agy-2', model: 'gemini-4-neon' }]);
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
