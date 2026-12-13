// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ReadAloudVoice from '../src/renderer/components/assistant-settings/ReadAloudVoice';

function install(mode: 'builtin' | 'cloud', accounts = true) {
  const prefsSet = vi.fn(async (p: any) => ({ readAloud: { mode, makerId: null, voice: null, ...p } }));
  (window as any).claude = {
    media: { prefsGet: async () => ({ readAloud: { mode, makerId: null, voice: null } }), prefsSet },
    tts: { status: async () => ({ settings: { mode }, route: mode, builtin: { state: 'ready' }, cloud: { ready: accounts, makerLabel: 'x', service: 'Google', voice: 'Kore' },
      makers: [{ id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck'], defaultVoice: 'Kore', hasAccount: accounts }] }),
      speak: vi.fn(async () => ({ ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: true, voiceLabel: 'Kore' })) },
  };
  return prefsSet;
}

describe('the Read-aloud voice card', () => {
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
  it('says to connect a key when no Google or OpenAI account is saved', async () => {
    install('cloud', false);
    render(<ReadAloudVoice />);
    await screen.findByText('No cloud voice is connected. Connect a Google or OpenAI key in Cloud providers.');
  });
});
