// The word under a file in the chat's file list says what happened to it, not how many times.
import { describe, it, expect } from 'vitest';
import { statusInfo } from '../src/renderer/components/session-drawer/file-row';

const file = (...types: string[]) => ({ versions: types.map((t, i) => ({ id: String(i), ts: '2026-01-01', sessionId: 's', type: t.split('+')[0], ...(t.endsWith('+comment') ? { comment: true } : {}) })) }) as any;

describe('statusInfo', () => {
  it.each([
    [['edit'], 'edited'],
    [['create'], 'created'],
    [['read', 'edit'], 'edited'],
    [['create', 'edit'], 'edited'],
    [['read'], 'viewed'],
    [['read', 'edit+comment', 'edit+comment'], 'commented'],
    [['create', 'edit+comment'], 'created'],
    [['edit', 'edit+comment'], 'edited'],
  ])('%j is %s', (types, word) => {
    expect(statusInfo(file(...types), false, 's')).toBe(word);
  });
});
