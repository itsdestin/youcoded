// The leftover tab of a chat taken to another device (state/hand-over-follow.ts).
import { describe, it, expect } from 'vitest';
import { openMovedChat } from '../src/renderer/state/hand-over-follow';

describe('the leftover tab\'s "Open chat"', () => {
  const press = async (answer: { ok: boolean; sessionId?: string; reason?: string }): Promise<string[]> => {
    const did: string[] = [];
    await openMovedChat('claude-code:c1', { openChat: async () => answer, show: (id) => did.push(`show ${id}`), showList: () => did.push('list') });
    return did;
  };
  it('shows the chat where it runs, and opens the Resume list (which offers "Continue here") when nothing can show it', async () => {
    expect(await press({ ok: true, sessionId: 's2' })).toEqual(['show s2']);
    expect(await press({ ok: false, reason: 'device-offline' })).toEqual(['list']);   // the computer is off or removed
    expect(await press({ ok: false, reason: 'id-clash' })).toEqual([]);
  });
});
