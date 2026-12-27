// An automation run's saved session sits among the chat folders and is never a chat: the Mesh neither copies nor counts it.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { repWorld } from './replicator-world';
import { tmp } from './helpers';
import { ChatFeed } from '../../src/main/mesh/chat-feed';
import { chatsOverUploadCap } from '../../src/main/mesh/switchover/lane';
import { isAutomationSlug } from '../../src/main/slug-encoding';

const CHAT = '5d2c7a10-1b3e-4c88-8a41-9e0f6b2d3c71';
const RUN = '6e3d8b21-2c4f-4d99-9b52-0f1a7c3e4d82';
const LATER = '7f4e9c32-3d5a-4eaa-8c63-1a2b8d4f5e93';
const RUN_FOLDER = '-home-destin--youcoded-automations-work-job1';
const put = (root: string, folder: string, id: string): void => {
  fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, folder, `${id}.jsonl`), Buffer.concat([cc.user('q'), cc.block('m1', 'end_turn', 'text'), cc.turnDuration()]));
};

describe('automation runs are not chats', () => {
  it('isAutomationSlug recognises a run folder on Linux and Windows paths, and nothing else', () => {
    expect(isAutomationSlug('-home-destin--youcoded-automations-work-abc')).toBe(true);
    expect(isAutomationSlug('C--Users-Destin--youcoded-automations-work-abc')).toBe(true);
    expect(isAutomationSlug('-home-destin-youcoded-dev')).toBe(false);
    expect(isAutomationSlug('-home-destin--youcoded-automations')).toBe(false);
  });

  it('the feed leaves a run out, both in its first look and in folders that appear while it watches', async () => {
    const R = await repWorld(['A'], { bound: true }); const A = R.devs.A;
    const dir = tmp('runs-claude-');
    const feed = new ChatFeed({ dir: path.join(tmp('runs-feed-'), 'feed'), roots: [{ runtime: 'claude-code', dir }], setId: R.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, scanMs: 3_600_000 });
    try {
      put(dir, '-synthetic-p', CHAT);
      put(dir, RUN_FOLDER, RUN);
      await feed.start(); await feed.idle();
      put(dir, `${RUN_FOLDER}2`, LATER);
      await new Promise((r) => setTimeout(r, 200));
      put(dir, '-synthetic-q', '8a5fad43-4e6b-4fbb-9d74-2b3c9e5a6fa4');
      await vi.waitFor(() => expect(feed.hasFile('claude-code:8a5fad43-4e6b-4fbb-9d74-2b3c9e5a6fa4')).toBe(true), { timeout: 10_000 });
      expect(feed.hasFile(`claude-code:${CHAT}`)).toBe(true);
      expect(feed.hasFile(`claude-code:${RUN}`)).toBe(false);
      expect(feed.hasFile(`claude-code:${LATER}`)).toBe(false);
    } finally { await feed.stop(); await R.stopAll?.(); }
  });

  it('a run is not reported as a chat the old sync could not hold', async () => {
    const dir = tmp('runs-cap-');
    put(dir, '-synthetic-p', CHAT);
    put(dir, RUN_FOLDER, RUN);
    expect(await chatsOverUploadCap([{ runtime: 'claude-code', dir }], 0)).toEqual([`claude-code:${CHAT}`]);
  });
});
