// @vitest-environment jsdom
// The model picker's Effort row for a built-in chat: only the levels the model supports, no Auto option,
// Off only when the model can be switched off, the chat's own choice (or its default) selected, and a pick
// saved through native.setEffort.
import React, { useEffect } from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import ModelPickerPopup from './ModelPickerPopup';
import { EscCloseProvider } from '../hooks/use-esc-close';
import { ChatProvider, useChatDispatch } from '../state/chat-context';
import { DESKTOP_WINDOW_CAPABILITIES } from '../../shared/capabilities';
import type { EffortChoices } from '../../shared/reasoning-types';

/** Puts the host's session record (what the real backend publishes) into the chat store. */
function Seed({ effort }: { effort: EffortChoices | null }) {
  const dispatch = useChatDispatch();
  useEffect(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's1' }); dispatch({ type: 'SESSION_CONTEXT', sessionId: 's1', context: { effort } as any }); }, [dispatch, effort]);
  return null;
}

function renderPicker(effort: EffortChoices | null, setEffort = vi.fn().mockResolvedValue({ status: 'changed' })) {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    native: { sessionsList: vi.fn().mockResolvedValue([]), setEffort },
    models: { onDownloadProgress: () => () => {} },
  };
  render(
    <EscCloseProvider><ChatProvider>
      <Seed effort={effort} />
      <ModelPickerPopup open onClose={() => {}} sessionId="s1" currentModel={null} onSelectModel={() => {}}
        provider="native" currentModelId="m" sendPtyCommand={() => true} />
    </ChatProvider></EscCloseProvider>,
  );
  return { setEffort };
}

const row = async () => screen.findByRole('tablist', { name: 'Effort' });
const labels = async () => Array.from((await row()).querySelectorAll('button')).map((b) => b.textContent);

describe('the model picker Effort row for a built-in chat', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('offers Off (the model can switch off) and only the levels the model has, with no Auto and nothing greyed', async () => {
    renderPicker({ chosen: 'medium', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], canTurnOff: true });
    expect(await labels()).toEqual(['Off', 'Minimal', 'Low', 'Medium', 'High', 'XHigh']);
    for (const b of (await row()).querySelectorAll('button')) expect(b).toBeEnabled();
    expect(screen.getByRole('tab', { name: 'Medium' })).toHaveAttribute('aria-selected', 'true');
  });

  it('has no Off for a model that cannot be switched off, and shows the default the host reports as chosen', async () => {
    renderPicker({ chosen: 'high', levels: ['low', 'medium', 'high'], canTurnOff: false });
    expect(await labels()).toEqual(['Low', 'Medium', 'High']);
    expect(screen.getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true');
  });

  it('a model that is only on or off gets Off and On, with On chosen for a new chat', async () => {
    renderPicker({ chosen: 'auto', levels: [], canTurnOff: true });
    expect(await labels()).toEqual(['Off', 'On']);
    expect(screen.getByRole('tab', { name: 'On' })).toHaveAttribute('aria-selected', 'true');
  });

  it('the widest row (Off and six levels) lays its options out side by side instead of scrolling', async () => {
    renderPicker({ chosen: 'medium', levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], canTurnOff: true });
    const r = await row();
    expect(await labels()).toEqual(['Off', 'Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max']);
    // No sideways-scrolling wrapper around the row (it used to scroll and clip its last options).
    expect(r.parentElement?.className ?? '').not.toMatch(/overflow-x-auto/);
  });

  it('saves a pick for THIS chat and shows it at once', async () => {
    const { setEffort } = renderPicker({ chosen: 'medium', levels: ['low', 'medium', 'high'], canTurnOff: true });
    fireEvent.click(await screen.findByRole('tab', { name: 'High' }));
    expect(setEffort).toHaveBeenCalledWith('s1', 'high');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'High' })).toHaveAttribute('aria-selected', 'true'));
    fireEvent.click(screen.getByRole('tab', { name: 'Off' }));
    expect(setEffort).toHaveBeenLastCalledWith('s1', 'off');
  });

  it('puts the row back when the save fails', async () => {
    renderPicker({ chosen: 'low', levels: ['low', 'high'], canTurnOff: false }, vi.fn().mockResolvedValue({ status: 'failed', reason: 'not-live' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'High' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Low' })).toHaveAttribute('aria-selected', 'true'));
  });

  it('is absent for a model with no thinking choice, and for a chat with no record', async () => {
    renderPicker({ chosen: 'auto', levels: [], canTurnOff: false });
    await screen.findByRole('dialog');
    expect(screen.queryByText('Effort')).toBeNull();
    cleanup();
    renderPicker(null);
    await screen.findByRole('dialog');
    expect(screen.queryByText('Effort')).toBeNull();
  });
});
