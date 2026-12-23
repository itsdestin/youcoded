import { describe, expect, it } from 'vitest';
import { dispatchSlashCommand } from '../src/renderer/state/slash-command-dispatcher';

describe('a slash with no word is a message', () => {
  it.each(['/ and then this', '/', '/\nnext line'])('%j is not run as a command', (raw) => {
    const r = dispatchSlashCommand({ raw, sessionId: 's', view: 'chat', files: [], dispatch: () => {}, timeline: [], callbacks: {} });
    expect(r).toEqual({ handled: false });
  });
});
