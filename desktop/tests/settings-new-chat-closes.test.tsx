// @vitest-environment jsdom
// A conversation started from Help's ticket or Contribute screen is what the person sees next: Settings closes.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';

const { nothing } = vi.hoisted(() => ({ nothing: () => ({ default: () => null }) }));
vi.mock('../src/renderer/components/AccountSection', nothing);
vi.mock('../src/renderer/components/assistant-settings/AssistantSettings', nothing);
vi.mock('../src/renderer/components/AppearanceSettings', nothing);
vi.mock('../src/renderer/components/BuddySettings', nothing);
vi.mock('../src/renderer/components/SoundSettings', nothing);
vi.mock('../src/renderer/components/PerformanceButton', nothing);
vi.mock('../src/renderer/components/SyncPanel', nothing);
vi.mock('../src/renderer/components/RemoteAccessSettings', nothing);
vi.mock('../src/renderer/components/ImportChatsButton', nothing);
vi.mock('../src/renderer/components/development/BugReportPopup', () => ({
  BugReportPopup: ({ onChatStarted }: { onChatStarted: () => void }) => <button onClick={onChatStarted}>ticket chat started</button>,
}));
vi.mock('../src/renderer/components/development/ContributePopup', () => ({
  ContributePopup: ({ onChatStarted }: { onChatStarted: () => void }) => <button onClick={onChatStarted}>contribute chat started</button>,
}));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useEditableSessionDefaults: () => ({ defaults: {}, setDefaults: () => {}, loaded: true }) }));

import SettingsBody from '../src/renderer/components/SettingsBody';

afterEach(cleanup);

describe('Settings after a conversation starts from it', () => {
  it.each(['ticket chat started', 'contribute chat started'])('closes (%s)', (name) => {
    (window as any).claude = {};
    const onChatStarted = vi.fn();
    render(<SettingsBody open onSendInput={() => {}} onChatStarted={onChatStarted} />);
    fireEvent.click(screen.getByRole('button', { name }));
    expect(onChatStarted).toHaveBeenCalledTimes(1);
  });
});
