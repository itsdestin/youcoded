import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { peerTitleMap, readCcSessionFiles } from '../src/main/peer-sessions';
import { cardDescriptionFor } from '../src/shared/prompt-card-rules';
import { HELD_MESSAGE_TITLE, type ParsedMenu } from '../src/shared/ink-select-parser';

let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); dir = ''; });

describe('your titles for Claude Code\'s session codes', () => {
  it('maps a session\'s code and socket address to your title, and leaves sessions not open in YouCoded out', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sessions-'));
    // Claude Code 2.1.339's file shape (fields trimmed); a file without a conversation id is another kind of record.
    fs.writeFileSync(path.join(dir, '9302.json'), JSON.stringify({ pid: 9302, sessionId: 'conv-a', name: 'youcoded-dev-15', messagingSocketPath: '/run/user/1000/cc-socks/9302.sock' }));
    fs.writeFileSync(path.join(dir, '9303.json'), JSON.stringify({ pid: 9303, sessionId: 'conv-b', name: 'youcoded-dev-a3' }));
    fs.writeFileSync(path.join(dir, '9283.json'), JSON.stringify({ peerToken: 'x' }));
    fs.writeFileSync(path.join(dir, '9284.json'), '{not json');
    const files = await readCcSessionFiles(dir);
    const map = peerTitleMap(files, (id) => (id === 'conv-a' ? 'Mesh build' : undefined));
    expect(map).toEqual({ 'youcoded-dev-15': 'Mesh build', 'uds:/run/user/1000/cc-socks/9302.sock': 'Mesh build' });
  });

  it('a missing folder reads as no sessions', async () => {
    expect(await readCcSessionFiles(path.join(os.tmpdir(), 'no-such-cc-sessions-folder'))).toEqual([]);
  });

  it('the held-message card names the sender by your title when there is one', () => {
    const menu = { title: HELD_MESSAGE_TITLE, promptLines: ['(peer claims name: youcoded-dev-eb)', '│ hello'] } as unknown as ParsedMenu;
    expect(cardDescriptionFor(menu, HELD_MESSAGE_TITLE, (c) => (c === 'youcoded-dev-eb' ? 'Mesh build' : undefined))).toContain('Your session "Mesh build"');
    expect(cardDescriptionFor(menu, HELD_MESSAGE_TITLE)).toContain('Your session "youcoded-dev-eb"');
  });
});
