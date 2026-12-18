// @vitest-environment jsdom
// The model picker's Effort row for a built-in chat: only the levels the model supports (the always-listed
// four greyed when missing), Off only when the model can be switched off, the chat's own choice selected,
// and a pick saved through native.setEffort.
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

  it('offers Auto, Off (the model can switch off) and the levels it supports; the missing standard level is greyed', async () => {
    renderPicker({ chosen: 'medium', levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], canTurnOff: true });
    expect(await labels()).toEqual(['Auto', 'Off', 'Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max']);
    expect(screen.getByRole('tab', { name: 'Max' })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'High' })).toBeEnabled();
    expect(screen.getByRole('tab', { name: 'Medium' })).toHaveAttribute('aria-selected', 'true');
  });

  it('has no Off for a model that cannot be switched off, and no Minimal/XHigh it does not have', async () => {
    renderPicker({ chosen: 'auto', levels: ['low', 'medium', 'high'], canTurnOff: false });
    expect(await labels()).toEqual(['Auto', 'Low', 'Medium', 'High', 'Max']);
    expect(screen.getByRole('tab', { name: 'Auto' })).toHaveAttribute('aria-selected', 'true');
  });

  it('saves a pick for THIS chat and shows it at once', async () => {
    const { setEffort } = renderPicker({ chosen: 'auto', levels: ['low', 'medium', 'high'], canTurnOff: true });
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
