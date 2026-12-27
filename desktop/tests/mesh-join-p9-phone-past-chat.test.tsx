// @vitest-environment jsdom
// On a phone, a previous chat that lives on another device is never restarted from a past tab.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { openPreviousChat, OPEN_RESUME_LIST_EVENT } from '../src/renderer/components/mesh/phone-past-chat';
import { usePastChatRequest, clearPastChatRequest, type PastChat } from '../src/renderer/state/past-chat-reader';

const chat = (mesh?: Record<string, unknown>) => ({ sessionId: 's1', name: 'N', projectSlug: 'p', projectPath: '/p', provider: 'claude',
  ...(mesh ? { mesh: { chatId: 'claude-code:s1', sessionId: 's1', deviceName: 'Laptop', deviceOnline: true, isThisDevice: false, contents: 'here', ...mesh } } : {}) }) as unknown as PastChat;

describe('a previous chat tapped on the phone', () => {
  afterEach(() => { cleanup(); clearPastChatRequest(); delete (window as any).claude; });

  it('opens as a past tab when it runs on this device', () => {
    const asked = renderHook(() => usePastChatRequest());
    act(() => openPreviousChat(chat()));
    expect(asked.result.current?.sessionId).toBe('s1');
  });

  it('on a device that is on, opens to watch and makes no past tab', async () => {
    const openChat = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { mesh: { openChat } };
    const asked = renderHook(() => usePastChatRequest());
    await act(async () => openPreviousChat(chat({})));
    expect(openChat).toHaveBeenCalledWith('claude-code:s1');
    expect(asked.result.current).toBeNull();
  });

  it('that cannot open there goes to the Resume list, never to a past tab', async () => {
    (window as any).claude = { mesh: { openChat: vi.fn(async () => ({ ok: false, reason: 'device-offline' })), chats: async () => [] } };
    const list = vi.fn();
    window.addEventListener(OPEN_RESUME_LIST_EVENT, list);
    const asked = renderHook(() => usePastChatRequest());
    await act(async () => openPreviousChat(chat({ deviceOnline: false })));
    expect(list).toHaveBeenCalled();
    expect(asked.result.current).toBeNull();
    window.removeEventListener(OPEN_RESUME_LIST_EVENT, list);
  });
});
