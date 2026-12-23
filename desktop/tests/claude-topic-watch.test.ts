// The Auto-Title topic file: polled until it exists, applied once per new topic, silent after stop.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../src/main/conversations/service', () => ({ mutateNamingRecord: async () => {} }));
import { createClaudeTopicWatch } from '../src/main/claude-topic-watch';

describe('createClaudeTopicWatch', () => {
  it('picks up a topic file written after the chat opened, once, and stops', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topics-'));
    const applyAutomaticTitle = vi.fn(async () => true);
    const watchers = new Map();
    const topics = createClaudeTopicWatch({ topicDir: dir, topicWatchers: watchers, lastTopics: new Map(), applyAutomaticTitle });
    topics.start('desk', 'claude');
    fs.writeFileSync(path.join(dir, 'topic-claude'), 'Fix the sink\n');
    await vi.waitFor(() => expect(applyAutomaticTitle).toHaveBeenCalledWith('desk', 'claude', 'claude', 'Fix the sink'), { timeout: 3500 });
    topics.stop('desk');
    expect(watchers.size).toBe(0);
    expect(applyAutomaticTitle).toHaveBeenCalledTimes(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
