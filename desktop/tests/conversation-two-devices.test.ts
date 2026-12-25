// One chat continued on two devices: whatever order the copies and the git sync run in, both sides survive.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import { mirrorIn, materializeOut } from '../src/main/conversations/transcript-mirror';
import type { SyncSpace } from '../src/main/sync-spaces/types';

vi.setConfig({ testTimeout: 120_000 });
let tmp = '';
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

async function setup() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-two-'));
  const bare = path.join(tmp, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
  const device = async (name: string) => {
    const root = path.join(tmp, name, 'space');
    fs.mkdirSync(path.join(root, 'transcripts'), { recursive: true });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root };
    const git = new GitTransport({ deviceName: name });
    await git.init(space); await git.setRemote(space, bare);
    const local = path.join(tmp, name, 'chat.jsonl');
    const synced = path.join(root, 'transcripts', 'chat.jsonl');
    return {
      local, synced, root,
      say: (line: string) => fs.appendFileSync(local, `${line}\n`),
      mirror: () => mirrorIn({ localJsonlPath: local, spaceTranscriptPath: synced }),
      take: () => materializeOut({ spaceTranscriptPath: synced, localJsonlPath: local }),
      push: () => git.push(space, 'sync'),
      pull: () => git.pull(space),
    };
  };
  const a = await device('A'); const b = await device('B');
  a.say('start'); await a.mirror(); await a.push(); await b.pull(); await b.take();
  return { a, b };
}

/** Every chat file under a folder, outside the git store. */
function chatFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '.youcoded' || e.name === 'remote.git') return [];
    const full = path.join(dir, e.name);
    return e.isDirectory() ? chatFiles(full) : [fs.readFileSync(full, 'utf8')];
  });
}

const A_SIZES = { 'A longer': 'from A, and much more of it', 'B longer': 'A', 'same size': 'from A' };

describe.each(Object.entries(A_SIZES))('%s', (_name, aTurn) => {
  // B's turn reaches its synced folder before or after A's arrives there.
  it.each(['copied before the pull', 'pulled before the copy'])('%s: neither turn is lost on either side', async (order) => {
    const { a, b } = await setup();
    a.say(aTurn); b.say('from B');
    await a.mirror(); await a.push();
    if (order === 'copied before the pull') await b.mirror();
    await b.pull();
    await b.mirror(); await b.take(); await b.push();
    await a.pull(); await a.take(); await a.mirror();
    const on = (device: typeof a) => chatFiles(path.dirname(device.root)).join('');
    // Each device still has its own turn, and A's reaches B. B's reaches A only if it was copied before the
    // pull (or is the longer one); otherwise it stays on B as a kept copy.
    expect(on(a)).toContain(`\n${aTurn}\n`);
    expect(on(b)).toContain(`\n${aTurn}\n`);
    expect(on(b)).toContain('\nfrom B\n');
    if (order === 'copied before the pull') expect(on(a)).toContain('\nfrom B\n');
  });
});

describe('a chat rewritten on one device is not treated as split for ever', () => {
  const kept = (file: string) => fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.diverged-'));

  it.each([
    ['cut short (/clear)', 'start\n', 0],
    ['rewritten shorter', 'summary\n', 1],
  ])('%s: the fuller chat comes back and nothing piles up', async (_n, rewritten, localCopies) => {
    const { a } = await setup();
    a.say('a long first answer'); await a.mirror();
    fs.writeFileSync(a.local, rewritten);
    await a.mirror(); await a.take();
    for (let i = 0; i < 3; i++) { a.say(`turn ${i} after`); await a.mirror(); await a.take(); }
    expect(kept(a.local)).toHaveLength(localCopies);
    expect(kept(a.synced)).toEqual([]);
    expect(fs.readFileSync(a.synced, 'utf8')).toBe(fs.readFileSync(a.local, 'utf8'));
  });

  it('a rewrite that then outgrows the synced copy keeps the old one once', async () => {
    const { a } = await setup();
    a.say('a long first answer'); await a.mirror();
    fs.writeFileSync(a.local, 'summary of everything so far, longer than before\n');
    for (let i = 0; i < 3; i++) { a.say(`turn ${i} after`); await a.mirror(); await a.take(); }
    expect(kept(a.synced)).toHaveLength(1);
    expect(kept(a.local)).toEqual([]);
  });

  it('a chat that only grew (compaction appends) keeps no copy', async () => {
    const { a } = await setup();
    for (const line of ['question', '{"compact":true}', 'summary', 'next']) { a.say(line); await a.mirror(); await a.take(); }
    expect(kept(a.synced)).toEqual([]);
    expect(kept(a.local)).toEqual([]);
  });
});
