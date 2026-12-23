import { describe, it, expect } from 'vitest';
import { mentionAt, rankFiles, isSuggestable, replaceMention } from '../src/shared/file-mention';
import { isPastedTextPath, LONG_PASTE_CHARS } from '../src/shared/pasted-text';

describe('when "@" opens the file list', () => {
  it('opens at the start of a word only', () => {
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAt('look at @rea', 12)).toEqual({ start: 8, query: 'rea' });
    expect(mentionAt('line one\n@x', 11)).toEqual({ start: 9, query: 'x' });
  });
  it('never for an email address, a finished word, or a second "@"', () => {
    expect(mentionAt('me@example.com', 14)).toBeNull();
    expect(mentionAt('write to me@', 12)).toBeNull();
    expect(mentionAt('@plan.md and', 12)).toBeNull();
    expect(mentionAt('@@', 2)).toBeNull();
  });
  it('reads only up to the caret', () => {
    expect(mentionAt('@readme now', 3)).toEqual({ start: 0, query: 're' });
  });
});

describe('what is suggested', () => {
  it('leaves out hidden files, dependency folders and anything holding a password or key', () => {
    for (const p of ['.env', '.ssh/id_rsa', 'a/.git/config', 'node_modules/x/index.js', 'id_rsa', 'keys/server.pem', 'native-secrets.json', 'youcoded-remote.json']) {
      expect(isSuggestable(p), p).toBe(false);
    }
    for (const p of ['plan.md', 'id_rsa.pub', 'src/secrets-handling.md', 'environment.ts']) expect(isSuggestable(p), p).toBe(true);
  });
  it('puts the named file first and shallow before deep', () => {
    expect(rankFiles(['docs/old/plan-b.md', 'my-plan.md', 'plan/readme.md', 'plan.md', 'zzz.txt'], 'plan'))
      .toEqual(['plan.md', 'docs/old/plan-b.md', 'my-plan.md', 'plan/readme.md']);
    expect(rankFiles(Array.from({ length: 200 }, (_, i) => `f${i}.txt`), '')).toHaveLength(50);
  });
});

describe('the box after picking', () => {
  it('is empty when the "@word" was all there was', () => {
    expect(replaceMention('@rea', 0, 4, 'README.md')).toEqual({ text: '', caret: 0 });
  });
  it('keeps the name in a sentence', () => {
    expect(replaceMention('compare @pl with last week', 8, 11, 'plan.md'))
      .toEqual({ text: 'compare plan.md with last week', caret: 16 });
    expect(replaceMention('open @pl', 5, 8, 'plan.md')).toEqual({ text: 'open plan.md ', caret: 13 });
  });
});

describe('a saved paste', () => {
  it('is recognised by its name on both routes, and only then', () => {
    expect(isPastedTextPath('/home/me/.cache/youcoded/pastes/youcoded-paste-17000-a1b2c3.txt')).toBe(true);
    expect(isPastedTextPath('/tmp/claude-desktop-uploads/17000-youcoded-paste.txt')).toBe(true);
    expect(isPastedTextPath('C:\\Temp\\17000-youcoded-paste.txt')).toBe(true);
    expect(isPastedTextPath('/home/me/notes/youcoded-paste-ideas.txt')).toBe(false);
    expect(LONG_PASTE_CHARS).toBe(5000);
  });
});
