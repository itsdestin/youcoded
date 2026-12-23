// @vitest-environment jsdom
// A command or skill picked from the list that was not typed into Claude Code.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { sayPickRefused } from '../src/renderer/state/refused-pick';
import { clearChatNotice, getChatNotice, showChatNotice } from '../src/renderer/state/chat-notice-store';
import { SKILL_CANT_START_NATIVE } from '../src/renderer/utils/notice-words';

const chat = (attentionState = 'ok') => () => ({ attentionState }) as any;
const pick = (kind: 'command' | 'skill', provider: string, state = 'ok') => {
  const notHere = vi.fn();
  sayPickRefused(kind, 's', provider, chat(state), notHere);
  return { notHere, text: getChatNotice('s')?.text };
};
afterEach(() => clearChatNotice('s'));

describe('sayPickRefused', () => {
  it('leaves the "answer it first" notice alone in a Claude Code chat', () => {
    showChatNotice('s', { key: 'held', tone: 'warn', text: 'Claude Code is waiting on something — answer it first.' } as any);
    for (const kind of ['command', 'skill'] as const) {
      const r = pick(kind, 'claude');
      expect(r.notHere).not.toHaveBeenCalled();
      expect(r.text).toBe('Claude Code is waiting on something — answer it first.');
    }
  });

  it('says a chat has ended, never that the runtime cannot do it', () => {
    expect(pick('command', 'claude', 'session-died').text).toBe("This session isn't running, so there's nothing to run the command in.");
    clearChatNotice('s');
    expect(pick('skill', 'claude', 'session-died').text).toBe("This session isn't running, so there's nothing to run the skill in.");
  });

  it('keeps the runtime and terminal sentences for those chats only', () => {
    expect(pick('command', 'native').notHere).toHaveBeenCalled();
    expect(pick('skill', 'native').text).toBe(SKILL_CANT_START_NATIVE);
    clearChatNotice('s');
    expect(pick('skill', 'shell').notHere).toHaveBeenCalled();
  });

  it('does not leave an Antigravity skill pick silent, and does not call it YouCoded-runtime', () => {
    expect(pick('skill', 'antigravity').text).toBe("That skill can't be started from here in this chat yet.");
  });
});
