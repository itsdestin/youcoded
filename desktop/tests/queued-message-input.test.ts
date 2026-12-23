import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { prepareClaudeQueueInput } from '../src/main/claude-queue-input';
import { retainQueueAttachments } from '../src/main/claude-queue-attachments';
import { verifyClaudeQueueEvidence } from '../src/main/claude-queue-evidence';
import { formatQueueWire, parseQueueWire } from '../src/shared/claude-queue-wire';
import type { QueueAttempt } from '../src/shared/conversation-queue-types';

// What a person's message becomes on its way into Claude Code (the "wire"), how clipboard pastes survive until it is
// sent, how the app takes its own additions back off, and how a sent message is proven from the saved transcript.
let root: string; let cwd: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'queued-input-')); cwd = path.join(root, 'project'); await fs.mkdir(cwd); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); });
const put = async (name: string, dir = cwd) => { const p = path.join(dir, name); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, 'file contents'); return p; };
const prep = (text: string, attachments: string[] = []) => prepareClaudeQueueInput({ text, attachments, cwd });
const q = JSON.stringify;

describe('a typed message becomes the words Claude Code receives', () => {
  it('leaves plain text alone and rewrites only real @files outside code, asking Claude to read them', async () => {
    const notes = await put('notes.md'); const visit = await put('folder/visit notes.md'); const jp = await put('資料.md'); const other = await put('other.txt');
    await put('example.com'); await put('code.py');
    const same = ['First line\n第二行 café 🧪',
      'Email ana@example.com. Example: `@code.py`\n```python\n@code.py\n```\n@missing.md',
      'Example:\n```python\n@code.py', // an unfinished fence swallows the rest, so nothing inside is touched
      '``@notes.md``', '````markdown\n```\n@notes.md\n```\n````', '~~~~\n~~~\n@notes.md\n~~~\n~~~~']; // longer delimiters close only on a matching run
    for (const text of same) expect(await prep(text)).toEqual({ wireText: text, files: [] });
    const r = await prep('Compare @notes.md and @"folder/visit notes.md".');
    expect(r.files).toEqual([notes, visit]);
    expect(r.wireText).toContain('Read this entire file: ' + q(notes));
    expect(r.wireText).toContain('Compare ' + q(notes) + ' and ' + q(visit) + '.');
    expect(r.wireText).not.toContain('@notes.md');
    const u = await prep(`Use @資料.md, then @${other}.`); // trailing punctuation stays; absolute and non-Latin names resolve
    expect(u.files).toEqual([jp, other]);
    expect(u.wireText).toContain(`Use ${q(jp)}, then ${q(other)}.`);
  });

  it('lists attachments at the end as plain lines, once each, and never changes the caller\'s list', async () => {
    const shot = await put('shot.png'); const notes = await put('notes.md');
    expect(await prep('What is this?', [shot])).toEqual({ wireText: 'What is this?\n\nAttached: ' + q(shot), files: [shot] });
    expect(await prep('', [shot])).toEqual({ wireText: 'Attached: ' + q(shot), files: [shot] });
    const both = await prep('Compare @notes.md', [shot, notes]); // attached AND mentioned: listed once, as a mention
    expect(both.wireText.startsWith('Read this entire file: ' + q(notes) + '\n')).toBe(true);
    expect(both.wireText.endsWith('Compare ' + q(notes) + '\n\nAttached: ' + q(shot))).toBe(true);
    const twice = [shot, shot]; const dup = await prep('Describe @shot.png', twice);
    expect(dup.files).toEqual([shot]); expect(twice).toEqual([shot, shot]);
    expect(dup.wireText).toMatch(/^Read this entire file:/);
    expect(dup.wireText).toMatch(/Do not assume the file contents were supplied automatically/);
  });

  it('drops the characters Claude Code\'s box always drops but keeps joiners real text needs', async () => {
    expect((await prep('a​b⁠c﻿\r\nd 👨‍👩 می‌خواهم')).wireText).toBe('abc\nd 👨‍👩 می‌خواهم');
    await expect(prep('​⁠')).rejects.toThrow(/nothing to send/i);
  });

  it('refuses what cannot be sent honestly rather than truncating or pretending', async () => {
    const notes = await put('notes.md'); const big = 262_144;
    await expect(prep('x'.repeat(big), [notes])).rejects.toThrow(/prepared.*too large/i);
    const mentions = '@notes.md '.repeat(20); // rewriting the mentions is what pushes this one over
    await expect(prep(mentions + 'x'.repeat(big - mentions.length))).rejects.toThrow(/prepared.*too large/i);
    await expect(prep('"'.repeat(big))).rejects.toThrow(/prepared.*too large/i); // quotes double when written as JSON
    await expect(prep('Read it', [path.join(cwd, 'gone.pdf')])).rejects.toThrow(/attachment.*unavailable/i);
    // A folder dragged onto the box is passed on as a path; refusing it left the message queued for good.
    expect((await prep('Look in here', [cwd])).wireText).toBe('Look in here\n\nAttached: ' + q(cwd));
    await expect(prep('x', Array(33).fill('a'))).rejects.toThrow(/too many/i);
    await expect(prep('x\0y')).rejects.toThrow(/invalid/i);
    await expect(prepareClaudeQueueInput({ text: 'x', attachments: [], cwd: 'relative' })).rejects.toThrow(/absolute/i);
  });
});

describe('queued clipboard pastes survive until the message is sent', () => {
  it('refuses a missing attachment at once and says which one, but takes a folder', async () => {
    const gone = path.join(root, 'report.pdf'); const clipboard = path.join(root, 'clipboard');
    await expect(retainQueueAttachments(root, randomUUID(), [gone], clipboard)).rejects.toMatchObject({ missingFile: gone });
    expect(await retainQueueAttachments(root, randomUUID(), [root], clipboard)).toEqual([root]);
  });

  it('keeps an expiring paste after its source disappears, but leaves ordinary project files pointing at the project', async () => {
    const clipboard = path.join(root, 'clipboard'); await fs.mkdir(clipboard);
    const paste = await put('paste-123.png', clipboard); const project = await put('project.png', root); const id = randomUUID();
    const [a, b] = await Promise.all([retainQueueAttachments(root, id, [paste, project], clipboard), retainQueueAttachments(root, id, [paste, project], clipboard)]);
    expect(a).toEqual(b); expect(a[1]).toBe(project); expect(a[0]).not.toBe(paste);
    await fs.rm(paste);
    expect(await fs.readFile(a[0], 'utf8')).toBe('file contents');
    expect(await retainQueueAttachments(root, id, [paste, project], clipboard)).toEqual(a);
  });

  it('cleans up only the copies it just made when a later file is missing, never files already accepted', async () => {
    const clipboard = path.join(root, 'clipboard'); await fs.mkdir(clipboard); const id = randomUUID();
    const a = await put('paste-1.png', clipboard); const b = await put('paste-2.png', clipboard);
    const accepted = await retainQueueAttachments(root, id, [a], clipboard);
    await expect(retainQueueAttachments(root, id, [a, b, path.join(clipboard, 'paste-3.png')], clipboard)).rejects.toThrow();
    expect(await fs.readFile(accepted[0], 'utf8')).toBe('file contents');
    expect(await fs.readdir(path.join(root, 'queue-files', id))).toHaveLength(1);
  });
});

describe('the app takes its own wording back off what Claude Code recorded', () => {
  it('restores the person\'s words and attached files, and leaves lookalike messages exactly as typed', () => {
    const wire = formatQueueWire('Compare "/p/notes.md"\nplease', ['/p/notes.md'], ['/q/shot one.png', '/q/b.txt']);
    expect(parseQueueWire(wire)).toEqual({ text: 'Compare "/p/notes.md"\nplease', attached: ['/q/shot one.png', '/q/b.txt'] });
    expect(parseQueueWire(formatQueueWire('', [], ['/q/a.png']))).toEqual({ text: '', attached: ['/q/a.png'] });
    expect(parseQueueWire(formatQueueWire('hi', ['/p/a.md'], []))).toEqual({ text: 'hi', attached: [] });
    for (const text of ['Attached: "/x.png"\nsee above', 'notes\nAttached: "/x.png"', 'Read this entire file: please', 'hello\n\nAttached: not-a-path'])
      expect(parseQueueWire(text)).toEqual({ text, attached: [] });
  });
});

describe('proving a message was recorded, from the original saved conversation', () => {
  const attempt: QueueAttempt = { attemptId: 'attempt', queueItemId: 'item', sendId: 'send', alias: { provider: 'claude', conversationId: 'original' }, incarnation: 'old', boundaryId: 'boundary', boundarySeq: 1, wireHash: 'a'.repeat(64), createdAt: 1 };
  const row = (extra: object = {}) => ({ uuid: 'row', sessionId: 'original', type: 'user', message: { role: 'user' }, ...extra });
  let dir: string;
  beforeEach(async () => { vi.spyOn(os, 'homedir').mockReturnValue(root); dir = path.join(root, '.claude', 'projects', 'original-project'); await fs.mkdir(dir, { recursive: true }); });
  const write = (conversation: string, rows: unknown[], complete = true) => fs.writeFile(path.join(dir, conversation + '.jsonl'), rows.map(r => typeof r === 'string' ? r : q(r)).join('\n') + (complete ? '\n' : ''));

  it('confirms only the exact id in the ORIGINAL conversation (human or queued-command row), never matching text or a new conversation', async () => {
    await write('current', [row({ sessionId: 'current' })]); await write('original', [row({ uuid: 'different-row' })]);
    expect(await verifyClaudeQueueEvidence(attempt, 'row')).toBe(false);
    await write('original', ['broken JSON', row({ message: { role: 'user', content: 'transformed content is irrelevant' } })]);
    expect(await verifyClaudeQueueEvidence(attempt, 'row')).toBe(true);
    await write('original', [{ uuid: 'queued-row', sessionId: 'original', type: 'attachment', attachment: { type: 'queued_command' } }]);
    expect(await verifyClaudeQueueEvidence(attempt, 'queued-row')).toBe(true);
  });

  it('stays "unknown" for a missing, cut-off, side-thread, wrong-session or non-human row, or a path-like conversation name', async () => {
    expect(await verifyClaudeQueueEvidence(attempt, 'row')).toBe(false);
    for (const bad of [row({ sessionId: 'other' }), row({ isSidechain: true }), row({ type: 'assistant', message: { role: 'assistant' } })]) {
      await write('original', [bad]); expect(await verifyClaudeQueueEvidence(attempt, 'row')).toBe(false);
    }
    await write('original', [row()], false); expect(await verifyClaudeQueueEvidence(attempt, 'row')).toBe(false);
    await write('original', [row()]);
    expect(await verifyClaudeQueueEvidence({ ...attempt, alias: { provider: 'claude', conversationId: '../original' } }, 'row')).toBe(false);
  });
});
