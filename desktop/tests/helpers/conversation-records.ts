// Shared setup for the conversation-record tests: a valid record builder and helpers that stage raw files in a
// provider folder (bypassing the store) so a test can set up conflict copies, garbage and half-finished heals.
import fs from 'fs';
import path from 'path';
import { RECORD_SCHEMA_VERSION, type ConversationRecord, type FlagState } from '../../src/main/conversations/store-core';

export function rec(over: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    schema: RECORD_SCHEMA_VERSION, id: 'sess-1', provider: 'claude', projectName: 'my-app',
    originalPath: '/home/a/my-app', title: 'Hello', lastActive: '2026-07-03T10:00:00.000Z', device: 'Laptop',
    flags: {}, transcriptRef: 'claude/transcripts/my-app/sess-1.jsonl', createdAt: '2026-07-01T09:00:00.000Z',
    note: '', noteUpdatedAt: '2026-07-01T09:00:00.000Z', ...over,
  };
}
export const recJson = (over: Partial<ConversationRecord> = {}) => JSON.stringify(rec(over), null, 2);
export const flag = (value: boolean, updatedAt: string): FlagState => ({ value, updatedAt });

export function stage(root: string, provider: string, fileName: string, content: string): void {
  const dir = path.join(root, provider);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), content);
}
// True when no file in `dir` still carries the healer's quarantine marker.
export const noHealingLeftovers = (dir: string) => fs.readdirSync(dir).every((n) => !n.includes('.healing-'));
