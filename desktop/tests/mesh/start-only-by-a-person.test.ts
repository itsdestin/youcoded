// Asking who a Claude Code chat's queue is STARTS a stopped chat on the computer that runs it (needs-program.ts), so only a person's send may ask. A new asker fails here: check a person caused it.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { needsProgram } from '../../src/main/mesh/watch/needs-program';

const root = path.resolve(__dirname, '../..');
const files = (pattern: string): string[] => execFileSync('git', ['grep', '-lE', pattern, '--', 'src/renderer', ':!src/renderer/dev', ':!*.test.*'], { cwd: root, encoding: 'utf8' }).trim().split('\n').sort();

describe('what starts a chat on the computer that runs it', () => {
  it('of the queue actions, only the send\'s own two', () => {
    const kinds = ['identity', 'enqueue', 'lookup', 'stop', 'remove', 'dismiss', 'send-now', 'checkout', 'ack', 'cancel', 'clear'];
    expect(kinds.filter((kind) => needsProgram('session:queue-action', { action: { kind } }))).toEqual(['identity', 'enqueue']);
  });
  it('the queue is asked for only by a send, and sends come only from a person\'s message', () => {
    expect(files("kind: ?'identity'")).toEqual(['src/renderer/state/submit-outgoing.ts']);
    // the box's Send; "Send" on a kept line; "Send again"; a message written for a chat before it had opened;
    // and "Try again" on a Claude error notice, which the person presses
    expect(files('sendToClaudeCode\\(')).toEqual(['src/renderer/components/ClaudeErrorNotice.tsx', 'src/renderer/components/InputBar.tsx', 'src/renderer/state/conversation-queue-actions.ts', 'src/renderer/state/submit-outgoing.ts', 'src/renderer/state/waiting-send.ts']);
  });
});
