// While Stop drives Claude Code's /workflows screen, what the person types must wait, or it lands in the
// middle of those keys (card #341).
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' } }));
vi.mock('../src/main/analytics-service', () => ({ noteMilestone: vi.fn() }));

import { sessionChannels, bindSessionOps } from '../src/main/ipc/session';
import { IPC } from '../src/shared/backend-contract';

const RULE = '─'.repeat(120);
const box = (text: string) => [RULE, `❯ ${text}`, RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');
const handler = (name: string) => sessionChannels.find((c) => c.name === name)!.handler as (p: any, ctx: any) => any;

afterEach(() => { bindSessionOps(null); vi.useRealTimers(); });

describe('typing while a workflow is being stopped', () => {
  it('holds the keys until the stop is over, then sends them in order', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    // A Claude Code that never redraws: the drive types its command, waits, and gives up.
    bindSessionOps({
      sessionManager: { sendInput: (_id: string, d: string) => { written.push(d); return true; } },
      screens: { hasTerminal: () => true, queueInputBlock: () => null, screenText: () => box(''), noteInput: () => {} },
    } as any);
    const stop = handler(IPC.SESSION_WORKFLOW_STOP)({ sessionId: 's', name: 'wf' }, {});
    await vi.advanceTimersByTimeAsync(100);
    handler(IPC.SESSION_INPUT)({ sessionId: 's', text: 'my message\r' }, {});
    handler(IPC.SESSION_INPUT)({ sessionId: 's', text: 'second\r' }, {});
    handler(IPC.SESSION_INPUT)({ sessionId: 'other', text: 'elsewhere\r' }, {});
    expect(written).toEqual(['/workflows', 'elsewhere\r']);
    await vi.advanceTimersByTimeAsync(20_000);
    await stop;
    expect(written).toEqual(['/workflows', 'elsewhere\r', 'my message\r', 'second\r']);
    // Once it is over, typing goes straight through again.
    handler(IPC.SESSION_INPUT)({ sessionId: 's', text: 'after\r' }, {});
    expect(written.at(-1)).toBe('after\r');
  });
});
