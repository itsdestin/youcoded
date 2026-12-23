import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgyStore } from '../../src/main/agy/store';
import { nativeStoreSlug } from '../../src/main/slug-encoding';
import { sideChatDir } from '../../src/main/mesh/old-chats-size';
import { derivedId, versionName, writeResumedChat } from '../../src/main/mesh/version-resume';
import { tmp } from './helpers';

const OLD = '11111111-2222-4333-8444-555555555555';
const HELPER = '99999999-8888-4777-8666-555555555555';
const line = (o: object): Buffer => Buffer.from(`${JSON.stringify(o)}\n`);

describe('resuming another version of a built-in chat', () => {
  it('writes a chat that needs nothing of the old one: its own ids for itself and its helpers, their reports, and the attached files', async () => {
    const home = tmp('resume-'); const root = path.join(home, 'sessions'); const dir = path.join(root, '-old'); const sideDir = path.join(home, 'side');
    const put = (f: string, b: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); };
    put(path.join(dir, `${OLD}.jsonl`), '{}\n');
    put(path.join(dir, `${OLD}.delegations.json`), JSON.stringify({ delegations: [{ childId: HELPER }] }));
    put(path.join(dir, `${HELPER}.jsonl`), `${JSON.stringify({ v: 1, sessionId: HELPER, parentSessionId: OLD })}\n`);
    put(path.join(dir, 'specialist-reports', `${HELPER}.report.md`), 'report');
    const att = ['att', 'a'.repeat(16), `1abc-${'b'.repeat(8)}-${'c'.repeat(12)}`, 'photo.png'];
    put(path.join(sideDir, 'files', sideChatDir(`native:${OLD}`), ...att), 'PICTURE');
    const newId = derivedId('v', '0');
    const file = await writeResumedChat({
      runtime: 'native', oldChat: `native:${OLD}`, oldIds: [OLD], oldFile: path.join(dir, `${OLD}.jsonl`), newId, title: 'T (version 2)',
      lines: [line({ v: 1, sessionId: OLD, cwd: '/theirs', title: 'T' }), line({ type: 'user-message', sessionId: OLD, data: { text: 'hi' } })],
      root: { runtime: 'native', dir: root }, folder: '-new', cwd: { from: '/theirs', to: '/mine' }, sideDir,
    });
    const made = fs.readFileSync(file, 'utf8');
    expect(made).not.toContain(OLD);
    expect(JSON.parse(made.split('\n')[0])).toEqual({ v: 1, sessionId: newId, cwd: '/mine', title: 'T (version 2)' });
    const child = derivedId(newId, HELPER);
    expect(JSON.parse(fs.readFileSync(path.join(root, '-new', `${newId}.delegations.json`), 'utf8')).delegations[0].childId).toBe(child);
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${child}.jsonl`), 'utf8'))).toEqual({ v: 1, sessionId: child, parentSessionId: newId });
    expect(fs.readFileSync(path.join(root, '-new', 'specialist-reports', `${child}.report.md`), 'utf8')).toBe('report');
    expect(fs.readFileSync(path.join(sideDir, 'files', sideChatDir(`native:${newId}`), ...att), 'utf8')).toBe('PICTURE');
    // the old chat's files are untouched
    expect(fs.readFileSync(path.join(dir, `${HELPER}.jsonl`), 'utf8')).toContain(OLD);
  });
  it('an Antigravity one keeps the new name over its old change lines, and starts a fresh agy conversation', async () => {
    const home = tmp('resume-agy-'); const root = path.join(home, '.youcoded', 'antigravity-sessions');
    const newId = derivedId('v', '0');
    await writeResumedChat({
      runtime: 'antigravity', oldChat: `antigravity:${OLD}`, oldIds: [OLD], oldFile: null, newId, title: 'T (version 2)',
      lines: [line({ v: 1, provider: 'antigravity', sessionId: OLD, cwd: '/theirs', createdAt: 1 }), line({ type: 'agy-set', set: { title: 'T' } }), line({ type: 'user-message', sessionId: OLD, uuid: 'u', data: { text: 'hi' } })],
      root: { runtime: 'antigravity', dir: root }, folder: nativeStoreSlug('/mine'), cwd: { from: '/theirs', to: '/mine' }, sideDir: path.join(home, 'side'),
    });
    const store = new AgyStore(home);
    expect(await store.readHeader('/mine', newId)).toMatchObject({ sessionId: newId, cwd: '/mine', title: 'T (version 2)', acpSessionId: null });
    expect((await store.readEvents('/mine', newId)).map((e) => e.sessionId)).toEqual([newId]);
  });
  it('numbers the name after the highest there is', () => {
    expect(versionName('T', ['T', 'Other (version 9)'])).toBe('T (version 2)');
    expect(versionName('T (version 2)', ['T', 'T (version 2)'])).toBe('T (version 3)');
  });
});
