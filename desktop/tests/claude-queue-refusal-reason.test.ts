// A refused send carries a reason code the chat can put into plain words; the technical text stays for the log.
import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { queueChannels } from '../src/main/ipc/queue';
import { retainQueueAttachments } from '../src/main/claude-queue-attachments';

describe('refusal reasons', () => {
  it('too many files', async () => {
    const payload = { sendEpoch: '11111111-1111-1111-1111-111111111111', sendId: 's1', originalText: 'x', displayContent: 'x', attachments: Array.from({ length: 33 }, (_, i) => `/tmp/${i}`) };
    const reply = await (queueChannels[0].handler as any)({ sessionId: 's', action: { kind: 'enqueue', queueId: '22222222-2222-2222-2222-222222222222', payload } }, {});
    expect(reply).toMatchObject({ status: 'rejected', reason: 'too-many-files' });
  });
  it('a pasted picture that cannot be read as a file', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'queue-reason-'));
    try {
      // A folder where the picture should be. (A picture that is gone is named instead: claude-queue-attachments.test.ts.)
      await mkdir(path.join(root, 'paste-1.png'));
      await expect(retainQueueAttachments(root, '22222222-2222-2222-2222-222222222222', [path.join(root, 'paste-1.png')], root, path.join(root, 'uploads')))
        .rejects.toMatchObject({ reason: 'file-unreadable' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
