// @vitest-environment jsdom
// A chat whose file can no longer be followed says so in the open chat, with a bug report.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatStoppedNotice } from '../src/renderer/components/mesh/ChatStopped';
import { chatStoppedWords } from '../src/renderer/components/mesh/mesh-words';

afterEach(() => { cleanup(); delete (window as any).claude; });
const show = async (fact: Record<string, unknown>) => {
  (window as any).claude = { mesh: { chats: vi.fn(async () => [{ chatId: 'claude-code:s1', ...fact }]), onNoticesChanged: () => () => {} } };
  render(<ChatStoppedNotice chatId="claude-code:s1" />);
  await act(async () => {});
};

describe('the open chat', () => {
  it('says a stopped chat and offers a bug report', async () => {
    await show({ syncStopped: true });
    expect(screen.getByText(chatStoppedWords.line)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeTruthy();
  });
  it('says nothing about a chat that is followed', async () => {
    await show({});
    expect(screen.queryByRole('button', { name: 'Report bug' })).toBeNull();
  });
});
