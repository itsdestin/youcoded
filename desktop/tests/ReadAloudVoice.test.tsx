// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ReadAloudVoice from '../src/renderer/components/assistant-settings/ReadAloudVoice';

function install(mode: 'builtin' | 'cloud', accounts = true, builtin: any = { state: 'ready' }) {
  const state = { builtin };
  const remove = vi.fn(async () => { state.builtin = { state: 'needs-download', sizeMb: 65 }; return { ok: true }; });
  const prefsSet = vi.fn(async (p: any) => ({ readAloud: { mode, makerId: null, voice: null, ...p } }));
  (window as any).claude = {
    capabilities: { mediaOwner: true },
    media: { prefsGet: async () => ({ readAloud: { mode, makerId: null, voice: null } }), prefsSet },
    tts: { remove, status: async () => ({ settings: { mode }, route: mode, builtin: state.builtin, cloud: { ready: accounts, makerLabel: 'x', service: 'Google', voice: 'Kore' },
      makers: [{ id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck'], defaultVoice: 'Kore', hasAccount: accounts }] }),
      speak: vi.fn(async () => ({ ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: true, voiceLabel: 'Kore' })) },
  };
  return Object.assign(prefsSet, { remove });
}

describe('the Read-aloud voice card', () => {
  it('is not drawn on a paired phone or remote browser (the setting belongs to the computer)', async () => {
    install('builtin');
    (window as any).claude.capabilities = { mediaOwner: false };
    const { container } = render(<ReadAloudVoice />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe('');
  });
  it('shows the built-in line and no pickers on Built-in', async () => {
    install('builtin');
    render(<ReadAloudVoice />);
    await screen.findByText('Reads on this computer with a free voice. Nothing is sent anywhere.');
    expect(screen.queryByText('Service')).toBeNull();
  });
  it('choosing Cloud saves the choice and shows the service and voice pickers', async () => {
    const set = install('builtin');
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'cloud' }));
    await screen.findByText('Service');
    expect(screen.getByText('Charged to your Google account.')).toBeTruthy();
  });
  it('says to connect a key when no Google, OpenAI or OpenRouter account is saved', async () => {
    install('cloud', false);
    render(<ReadAloudVoice />);
    await screen.findByText('No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.');
  });

  it('offers Remove voice on the Built-in row when the voice is on this computer, and asks in place before deleting', async () => {
    const set: any = install('builtin');
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove voice' }));
    expect(set.remove).not.toHaveBeenCalled();
    await screen.findByText('Remove the voice from this computer? You can download it again later.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(set.remove).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove voice' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(set.remove).toHaveBeenCalledTimes(1));
    await screen.findByText('The voice is not on this computer. It downloads the first time you use Read aloud.');
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
  });
  it('has no Remove voice when the voice is not downloaded or on a phone', async () => {
    install('builtin', true, { state: 'needs-download', sizeMb: 65 });
    render(<ReadAloudVoice />);
    await screen.findByText('The voice is not on this computer. It downloads the first time you use Read aloud.');
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
  });
});
