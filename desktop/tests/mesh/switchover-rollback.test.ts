// Rollback: the store written back to today's folders under the prefix rule (design 7.3, D-14 / INV-15 / LT-12).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportOutcome, exportStoreToOld, type RollbackChat, type RollbackSource } from '../../src/main/mesh/switchover/rollback';
import { parseRecord } from '../../src/main/conversations/store-core';
import { ccChat, homeIn, putCc, putMirror, snapshot } from './switchover-kit';
import { tmp } from './helpers';

const NOW = Date.UTC(2026, 11, 20);
/** A fake store: chats with versions whose lines are arrays. */
function source(chats: Array<RollbackChat & { data: Record<string, Buffer[]> }>): RollbackSource {
  const all = new Map<string, Buffer[]>(); for (const c of chats) for (const [k, v] of Object.entries(c.data)) all.set(k, v);
  return { chats: async () => chats.map(({ data: _d, ...c }) => c), lines: async (v, from, to) => (all.get(v) as Buffer[]).slice(from, to) };
}
const chat = (id: string, versions: Record<string, Buffer[]>, over: Partial<RollbackChat> = {}): RollbackChat & { data: Record<string, Buffer[]> } => ({ chatId: `claude-code:${id}`, runtime: 'claude-code', title: 'A title', project: '/synthetic/project', lastUsedMs: NOW, deleted: false, versions: Object.entries(versions).map(([version, l]) => ({ version, lines: l.length, stored: 'here' as const })), data: versions, ...over });
const setup = () => { const h = homeIn(tmp('rb-home-')); return { h, conv: h.folders.oldSyncConversationsDir!, report: tmp('rb-report-'), opts: (src: RollbackSource) => ({ source: src, conversationsDir: h.folders.oldSyncConversationsDir!, deviceName: 'Laptop', now: () => NOW, reportDir: path.join(tmp('rb-report-'), 'switchover') }) }; };
const mirrorPath = (conv: string, id: string, name = `${id}.jsonl`): string => path.join(conv, 'claude', 'transcripts', 'project', name);

describe('rollback writes the store back under the prefix rule', () => {
  it('a new chat is written whole with a record; the working folder (~/.claude/projects) is never touched', async () => {
    const s = setup(); const l = ccChat('a', 2); putCc(s.h, 'other', ccChat('o', 1));
    const before = snapshot(s.h.folders.claudeProjectsDir!);
    const r = await exportStoreToOld(s.opts(source([chat('a', { v1: l })])));
    expect(r.written).toEqual(['claude-code:a']); expect(r.recordsWritten).toBe(1);
    expect(fs.readFileSync(mirrorPath(s.conv, 'a')).equals(Buffer.concat(l))).toBe(true);
    const rec = parseRecord(fs.readFileSync(path.join(s.conv, 'claude', 'a.json'), 'utf8'));
    expect(rec).toMatchObject({ id: 'a', provider: 'claude', projectName: 'project', title: 'A title', transcriptRef: 'claude/transcripts/project/a.jsonl' });
    expect(snapshot(s.h.folders.claudeProjectsDir!)).toBe(before);
  });

  it('a shorter destination that is the start of the store\'s copy is extended; a longer one is left exactly as it is; an equal one is skipped; a rerun changes nothing', async () => {
    const s = setup(); const full = ccChat('e', 3);
    putMirror(s.h, 'ext', full.slice(0, 5)); putMirror(s.h, 'long', full); putMirror(s.h, 'eq', full.slice(0, 10));
    const longBefore = fs.readFileSync(mirrorPath(s.conv, 'long'));
    const src = source([chat('ext', { v1: full }), chat('long', { v2: full.slice(0, 10) }), chat('eq', { v3: full.slice(0, 10) })]);
    const r = await exportStoreToOld(s.opts(src));
    expect(r.written).toEqual(['claude-code:ext']); expect(r.keptLonger).toEqual(['claude-code:long']); expect(r.alreadyThere).toBe(1);
    expect(fs.readFileSync(mirrorPath(s.conv, 'ext')).equals(Buffer.concat(full))).toBe(true);
    expect(fs.readFileSync(mirrorPath(s.conv, 'long')).equals(longBefore)).toBe(true);
    const snap = snapshot(s.conv);
    const again = await exportStoreToOld(s.opts(src));
    expect(again.written).toEqual([]); expect(snapshot(s.conv)).toBe(snap);
  });

  it('a destination that differs is never overwritten: the store\'s copy goes out under the old conflict name; extra versions do too', async () => {
    const s = setup(); const base = ccChat('b', 1);
    const theirs = [...base, ...ccChat('theirs', 1)]; const mine = [...base, ...ccChat('mine', 1)];
    putMirror(s.h, 'clash', theirs);
    const second = ccChat('second', 1);
    const r = await exportStoreToOld(s.opts(source([chat('clash', { v1: mine }), chat('twoversions', { v2: ccChat('main', 1), v3: second })])));
    expect(fs.readFileSync(mirrorPath(s.conv, 'clash')).equals(Buffer.concat(theirs))).toBe(true);
    expect(fs.readFileSync(mirrorPath(s.conv, 'clash', 'clash (from Laptop, 2026-12-20).jsonl')).equals(Buffer.concat(mine))).toBe(true);
    expect(fs.readFileSync(mirrorPath(s.conv, 'twoversions', 'twoversions (from Laptop, 2026-12-20).jsonl')).equals(Buffer.concat(second))).toBe(true);
    expect(r.asVersions).toContain('claude-code:clash');
  });

  it('a chat whose lines were let go here is SKIPPED (never a stub over a full file); deleted chats are not written and are listed for the user', async () => {
    const s = setup(); const full = ccChat('ev', 3);
    putMirror(s.h, 'evicted', full);
    const src = source([chat('evicted', { v1: [] }, { versions: [{ version: 'v1', lines: 15, stored: 'evicted' }] }), chat('gone', { v2: ccChat('g', 1) }, { deleted: true })]);
    const before = fs.readFileSync(mirrorPath(s.conv, 'evicted'));
    const o = s.opts(src); const r = await exportStoreToOld(o);
    expect(r.skippedEvicted).toEqual(['claude-code:evicted']); expect(r.deleted).toEqual(['claude-code:gone']);
    expect(fs.readFileSync(mirrorPath(s.conv, 'evicted')).equals(before)).toBe(true);
    expect(fs.existsSync(mirrorPath(s.conv, 'gone'))).toBe(false);
    const report = JSON.parse(fs.readFileSync(path.join(o.reportDir, 'rollback-report.json'), 'utf8'));
    expect(report.deletedChats).toEqual(['claude-code:gone']);
    expect(JSON.stringify(report)).not.toContain('question');            // chat ids only, never text
  });

  it('an existing record is never replaced; a copy cut short by a kill leaves no half file and the rerun finishes', async () => {
    const s = setup(); const l = ccChat('r', 2);
    fs.mkdirSync(path.join(s.conv, 'claude'), { recursive: true }); fs.writeFileSync(path.join(s.conv, 'claude', 'r.json'), '{"keep":"me"}');
    const src = source([chat('r', { v1: l })]);
    // the first read of the store's lines (to learn its length and chain) works; the second (the copy itself, after the temp file exists) is cut by a kill
    let calls = 0;
    const o = s.opts({ chats: src.chats, lines: async (v, a2, b2) => { if (++calls >= 2) throw new Error('killed'); return src.lines(v, a2, b2); } });
    const r1 = await exportStoreToOld(o);
    expect(r1.problems.length).toBeGreaterThan(0); expect(fs.existsSync(mirrorPath(s.conv, 'r'))).toBe(false);   // nothing half-written under the real name
    expect(fs.readdirSync(path.dirname(mirrorPath(s.conv, 'r'))).filter((n) => !n.includes('.tmp.'))).toEqual([]);
    calls = 0; expect((await exportOutcome(o)).ok).toBe(false);
    const r2 = await exportStoreToOld(s.opts(src));
    expect(r2.problems).toEqual([]); expect(fs.readFileSync(mirrorPath(s.conv, 'r')).equals(Buffer.concat(l))).toBe(true);
    expect(fs.readFileSync(path.join(s.conv, 'claude', 'r.json'), 'utf8')).toBe('{"keep":"me"}');
    expect((await exportOutcome(s.opts(src))).ok).toBe(true);
  });

  it('refuses relative folders', async () => {
    await expect(exportStoreToOld({ source: source([]), conversationsDir: 'Conversations', deviceName: 'x', now: () => 0, reportDir: '/tmp/x' })).rejects.toThrow(/absolute/);
  });
});
