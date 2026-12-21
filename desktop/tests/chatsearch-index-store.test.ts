import {
  describe, it, expect, beforeEach, afterEach, vi,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  chatsearchDir, turnsPath, statePath, acquireBuildLock, refreshTurns, readState,
} from '../src/main/chatsearch-index/index-store';
import { decodeTurnLine, CHATSEARCH_FORMAT_VERSION } from '../src/main/chatsearch-index/index-format';

let tmp: string;
let dir: string;

const ccLine = (text: string, ts = '2026-07-26T18:04:11.000Z') => JSON.stringify({
  type: 'user', promptId: 'p', uuid: `u-${text}`, timestamp: ts,
  message: { role: 'user', content: text },
}) + '\n';

// Transcripts must clear MIN_TRANSCRIPT_BYTES-free scanning; the turns builder
// applies no size floor, so short fixtures are fine.
function writeTranscript(rel: string, body: string): string {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
}

const readTurns = () =>
  fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')
    .split('\n').filter(Boolean).map(decodeTurnLine);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chatsearch-'));
  dir = chatsearchDir(tmp);
  fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe('refreshTurns', () => {
  it('indexes a new transcript from zero', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('first') + ccLine('second'));
    const stats = await refreshTurns({
      dir, provider: 'claude',
      conversations: [{ id: 'a', transcriptPath: p }],
    });

    const turns = readTurns();
    expect(turns.map((t) => t!.text)).toEqual(['first', 'second']);
    expect(turns.map((t) => t!.turn)).toEqual([1, 2]);
    expect(stats.get('a')).toMatchObject({ turnCount: 2 });
  });

  // The whole point of the state sidecar: a grown transcript is appended from
  // its recorded offset, not re-read whole.
  it('appends only new turns when a transcript grows', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('first'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });

    fs.appendFileSync(p, ccLine('second'));
    const stats = await refreshTurns({ dir, provider: 'claude', conversations });

    const turns = readTurns();
    expect(turns.map((t) => t!.text)).toEqual(['first', 'second']);
    expect(turns.map((t) => t!.turn)).toEqual([1, 2]);
    expect(stats.get('a')!.turnCount).toBe(2);
  });

  it('is a no-op when nothing changed', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('only'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });
    const before = fs.readFileSync(turnsPath(dir, 'claude'), 'utf8');

    await refreshTurns({ dir, provider: 'claude', conversations });
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(before);
  });

  // /clear rewrites and compaction shrink the file. Resuming from the old offset
  // would splice unrelated bytes together, so a shrunk transcript re-reads whole.
  it('re-reads from zero when a transcript shrinks', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('old-one') + ccLine('old-two'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });

    fs.writeFileSync(p, ccLine('rewritten'));
    await refreshTurns({ dir, provider: 'claude', conversations });

    const turns = readTurns().filter((t) => t!.conversationId === 'a');
    expect(turns.map((t) => t!.text)).toEqual(['rewritten']);
    expect(turns.map((t) => t!.turn)).toEqual([1]);
  });

  // Tombstone rule: the transcript is gone, but its indexed turns are the whole
  // reason the backstop is valuable. Never delete them.
  it('keeps indexed turns when the transcript disappears', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('remembered'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });

    fs.rmSync(p);
    const stats = await refreshTurns({ dir, provider: 'claude', conversations });

    expect(readTurns().map((t) => t!.text)).toEqual(['remembered']);
    expect(stats.get('a')!.turnCount).toBe(1);
  });

  // The 687-symlink incident, applied to the index: a symlinked transcript is
  // skipped entirely rather than indexed under the wrong conversation.
  it('skips a symlinked transcript', async () => {
    writeTranscript('t/real.jsonl', ccLine('real'));
    const link = path.join(tmp, 't', 'link.jsonl');
    try { fs.symlinkSync('real.jsonl', link, 'file'); } catch { return; } // no symlink support

    await refreshTurns({
      dir, provider: 'claude',
      conversations: [{ id: 'linked', transcriptPath: link }],
    });

    const indexed = fs.existsSync(turnsPath(dir, 'claude'))
      ? readTurns().filter((t) => t!.conversationId === 'linked')
      : [];
    expect(indexed).toEqual([]);
  });

  it('records first/last turn timestamps in the state file', async () => {
    const p = writeTranscript('t/a.jsonl',
      ccLine('one', '2026-07-01T00:00:00.000Z') + ccLine('two', '2026-07-09T00:00:00.000Z'));
    await refreshTurns({ dir, provider: 'claude', conversations: [{ id: 'a', transcriptPath: p }] });

    const st = readState(dir, 'claude');
    expect(st.conversations.a.firstTurnTs).toBe('2026-07-01T00:00:00.000Z');
    expect(st.conversations.a.lastTurnTs).toBe('2026-07-09T00:00:00.000Z');
  });

  // Finding 1: refreshTurns writes turns THEN state. If a process dies in
  // between, the turns are on disk but the offset that would prevent
  // re-reading them was never committed. `turnsBytes` in the state file lets
  // the next cycle detect and truncate the orphaned tail before it can be
  // duplicated.
  it('repairs an interrupted write on the next refresh', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('first') + ccLine('second'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });

    const committed = fs.readFileSync(turnsPath(dir, 'claude'), 'utf8');
    expect(readState(dir, 'claude').turnsBytes).toBe(Buffer.byteLength(committed, 'utf8'));

    // Simulate a crash between the turns write and the state write: an
    // orphaned line lands on disk whose offset was never recorded in state.
    fs.appendFileSync(turnsPath(dir, 'claude'), 'not-json-and-never-committed\n');
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).not.toBe(committed);

    await refreshTurns({ dir, provider: 'claude', conversations });

    // The orphaned tail is gone and the real content is intact, un-duplicated.
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(committed);
    const turns = readTurns();
    expect(turns.map((t) => t!.text)).toEqual(['first', 'second']);
  });

  // Guard the other edge: a state file written before `turnsBytes` existed
  // (or one that simply has no entry yet) must never be read as "truncate to
  // zero" — that would destroy a valid pre-existing index.
  it('does not truncate when the state file has no turnsBytes yet', async () => {
    const p = writeTranscript('t/a.jsonl', ccLine('legacy'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    const size = fs.statSync(p).size;

    // Write both files directly, as if produced by code that predates
    // turnsBytes: the conversation's offset already covers the whole
    // transcript, so a normal refresh is a no-op — the only way to observe a
    // regression here is if the truncation guard fired anyway.
    fs.writeFileSync(
      turnsPath(dir, 'claude'),
      JSON.stringify({ c: 'a', t: 1, ts: '2026-01-01T00:00:00.000Z', x: 'legacy' }) + '\n',
    );
    fs.writeFileSync(statePath(dir, 'claude'), JSON.stringify({
      v: CHATSEARCH_FORMAT_VERSION,
      provider: 'claude',
      conversations: {
        a: { offset: size, size, turnCount: 1, firstTurnTs: '2026-01-01T00:00:00.000Z', lastTurnTs: '2026-01-01T00:00:00.000Z' },
      },
    }));
    expect(readState(dir, 'claude').turnsBytes).toBeUndefined();
    const before = fs.readFileSync(turnsPath(dir, 'claude'), 'utf8');

    await refreshTurns({ dir, provider: 'claude', conversations });

    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(before);
  });

  // MINOR finding (final review): a transcript bigger than MAX_CHUNK_BYTES only
  // gets partially read in one cycle (the rest catches up on the next trigger),
  // but the recorded `size` was the FULL file size regardless — so the reported
  // sizeBytes claimed the whole conversation was indexed when only the first
  // chunk actually was. It must report what was actually consumed instead.
  it('reports only what was actually consumed when a transcript exceeds one chunk', async () => {
    // MAX_CHUNK_BYTES is 8MB; a handful of large lines clears that without
    // needing thousands of tiny ones (keeps the test fast).
    const bigText = 'x'.repeat(700_000); // ~700KB of content per line
    let body = '';
    for (let i = 0; i < 13; i++) body += ccLine(`${bigText}-${i}`);
    const p = writeTranscript('t/big.jsonl', body);
    const fullSize = fs.statSync(p).size;
    expect(fullSize).toBeGreaterThan(8 * 1024 * 1024);

    const stats = await refreshTurns({
      dir, provider: 'claude', conversations: [{ id: 'big', transcriptPath: p }],
    });

    const reported = stats.get('big')!.sizeBytes;
    expect(reported).toBeLessThan(fullSize); // must not claim more than was indexed
    expect(reported).toBe(readState(dir, 'claude').conversations.big.offset); // matches what was actually consumed
  });

  it('skips a single line larger than one chunk and keeps indexing after it', async () => {
    const huge = 'x'.repeat(8 * 1024 * 1024 + 1000);
    const p = writeTranscript('t/huge.jsonl', ccLine(huge) + ccLine('after the huge line'));
    await refreshTurns({ dir, provider: 'claude', conversations: [{ id: 'h', transcriptPath: p }] });
    await refreshTurns({ dir, provider: 'claude', conversations: [{ id: 'h', transcriptPath: p }] });
    expect(readTurns().length).toBe(1);
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toContain('after the huge line');
  });

  it('indexes a native session, skipping its header line', async () => {
    const header = JSON.stringify({ v: 1, sessionId: 'n1', harnessId: 'assistant', cwd: '/x', createdAt: 1 }) + '\n';
    const msg = JSON.stringify({
      type: 'user-message', sessionId: 'n1', uuid: 'u', timestamp: 1785990913428, data: { text: 'native hello' },
    }) + '\n';
    const p = writeTranscript('n/n1.jsonl', header + msg);

    await refreshTurns({
      dir, provider: 'native', lane: 'native',
      conversations: [{ id: 'n1', transcriptPath: p }],
    });

    const lines = fs.readFileSync(turnsPath(dir, 'native'), 'utf8').split('\n').filter(Boolean);
    expect(lines.map((l) => decodeTurnLine(l)!.text)).toEqual(['native hello']);
  });
});

describe('acquireBuildLock', () => {
  // ~/.youcoded/ is shared by the live app and every dev instance. Two builders
  // appending to the same turns file would double-index or corrupt it.
  it('grants the lock once and refuses a second holder', async () => {
    const release = await acquireBuildLock(dir);
    expect(release).not.toBeNull();

    const second = await acquireBuildLock(dir);
    expect(second).toBeNull();

    release!();
    const third = await acquireBuildLock(dir);
    expect(third).not.toBeNull();
    third!();
  });

  it('takes over a stale lock', async () => {
    const lock = path.join(dir, '.build-lock');
    fs.mkdirSync(lock, { recursive: true });
    const old = Date.now() - 10 * 60_000;
    fs.utimesSync(lock, new Date(old), new Date(old));

    const release = await acquireBuildLock(dir);
    expect(release).not.toBeNull();
    release!();
  });

  // MINOR finding (final review): the live app and a run-dev.sh instance
  // sharing ~/.youcoded/ is the normal case, so two builders can both observe
  // the same stale lock. The old rmSync-then-mkdirSync takeover was not
  // atomic across them — one builder's rmSync could delete the lock directory
  // the OTHER had just recreated, so both would believe they held it. The fix
  // renames the stale lock to a unique claim path first; renameSync is a
  // single atomic syscall, so only one process can ever win it.
  //
  // acquireBuildLock's body has no real await point (every fs call is sync),
  // so two calls in the SAME process cannot genuinely interleave mid-function
  // — reproducing the actual cross-process race needs real OS concurrency,
  // which is disproportionate machinery for this fix. What IS deterministically
  // testable here is the failure path the fix relies on: if the atomic claim
  // step itself cannot complete (for any reason, including a concurrent
  // builder already occupying that exact path), acquireBuildLock must back off
  // cleanly with null rather than throw or leave a half-taken-over lock.
  it('backs off cleanly instead of throwing when the atomic stale-lock claim cannot complete', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const lock = path.join(dir, '.build-lock');
      fs.mkdirSync(lock, { recursive: true });
      const old = now - 10 * 60_000;
      fs.utimesSync(lock, new Date(old), new Date(old));

      // Pre-occupy the exact claim path this takeover would rename into, with
      // real content inside it — POSIX rename() onto a NON-empty existing
      // directory fails, which is the same shape of failure a losing
      // concurrent renameSync would hit (ENOENT on the source instead, but
      // either way the claim step fails and must be handled the same way).
      const claim = `${lock}.stale-${process.pid}-${now}`;
      fs.mkdirSync(claim, { recursive: true });
      fs.writeFileSync(path.join(claim, 'occupied'), 'x');

      const release = await acquireBuildLock(dir);

      expect(release).toBeNull();
      fs.rmSync(claim, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('refreshTurns for an Antigravity chat', () => {
  it('finds the words a person said in a chat saved in our own lane', async () => {
    const { AgyStore } = await import('../src/main/agy/store');
    const store = new AgyStore(tmp);
    await store.create({ v: 1, provider: 'antigravity', sessionId: 'agy-chat', acpSessionId: 'S', cwd: '/work/proj', createdAt: 1 });
    await store.append('/work/proj', { type: 'user-message', sessionId: 'agy-chat', uuid: 'u1', timestamp: Date.parse('2026-07-26T18:04:11.000Z'), data: { text: 'where is the zebra report' } } as never);
    await store.append('/work/proj', { type: 'assistant-text', sessionId: 'agy-chat', uuid: 'u2', timestamp: 2, data: { text: 'in the reports folder', partId: 'p' } } as never);
    const stats = await refreshTurns({ dir, provider: 'antigravity', lane: 'antigravity', conversations: [{ id: 'agy-chat', transcriptPath: store.pathFor('/work/proj', 'agy-chat') }] });
    const turns = fs.readFileSync(turnsPath(dir, 'antigravity'), 'utf8').split('\n').filter(Boolean).map(decodeTurnLine);
    expect(turns.map((t) => t!.text)).toEqual(['where is the zebra report']);
    expect(stats.get('agy-chat')).toMatchObject({ turnCount: 1 });
  });
});
