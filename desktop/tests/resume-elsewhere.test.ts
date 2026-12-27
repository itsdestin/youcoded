import { describe, expect, it, vi } from 'vitest';
import { elsewhereChat, openWhereItRuns, takeWanted } from '../src/renderer/components/mesh/resume-elsewhere';

// The start gate's way out: a refused resume is never a dead end.
describe('a resume refused because another device has the chat', () => {
  it('reads the chat out of the refusal as it arrives through the app, and nothing out of other failures', () => {
    expect(elsewhereChat(new Error("Error invoking remote method 'session:create': Error: mesh-chat-elsewhere:claude-code:ab-12"))).toBe('claude-code:ab-12');
    expect(elsewhereChat(new Error('project-missing'))).toBeNull();
  });
  it('opens it as a view when the other device is on, without opening the Resume list', async () => {
    const list = vi.fn();
    expect(await openWhereItRuns('claude-code:a', async () => ({ ok: true }), list)).toBe(true);
    expect(list).not.toHaveBeenCalled();
  });
  it('otherwise opens the Resume list and hands it that row once', async () => {
    const list = vi.fn();
    const rows = [{ mesh: { chatId: 'claude-code:b' } }, { mesh: { chatId: 'claude-code:c' } }, {}];
    expect(await openWhereItRuns('claude-code:c', async () => ({ ok: false }), list)).toBe(false);
    expect(list).toHaveBeenCalled();
    expect(takeWanted([])).toBeNull();
    expect(takeWanted(rows)).toBe(rows[1]);
    expect(takeWanted(rows)).toBeNull();
  });
});
