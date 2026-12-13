// Per-chat media spending ledger (card 267, design §5/§6). Every test uses a temp
// home so the real ~/.youcoded is never touched.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaLedger, resolveChatKey } from '../src/main/media/ledger';

let home: string;
let file: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-ledger-'));
  file = path.join(home, '.youcoded', 'media-spend.json');
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

async function fresh(opts: Partial<ConstructorParameters<typeof MediaLedger>[0]> = {}) {
  const l = new MediaLedger({ homeRoot: home, lockWaitMs: 300, pidStartTime: async () => null, ...opts });
  await l.init();
  return l;
}
/** Reserve → sent → settled in one go. */
async function spend(l: MediaLedger, chat: string, estimate: number, cost = estimate) {
  const r = await l.reserve(chat, estimate, 'acct');
  if (!r.ok) throw new Error('reserve refused');
  await l.markSent(chat, r.chargeId);
  await l.settle(chat, r.chargeId, cost);
  return r.chargeId;
}

describe('persistence', () => {
  it('spend → fresh module on the same file → same total, limit and allow', async () => {
    const a = await fresh();
    await spend(a, 'c1', 1.25);
    await a.setAllowChat('c1', true);
    await a.setLimit('c1', 10, a.limitOptions('c1'));
    const b = await fresh();
    const v = b.view('c1');
    expect(v.spentUsd).toBeCloseTo(1.25);
    expect(v.limitUsd).toBe(10);
    expect(v.allowChat).toBe(true);
  });
  it('default limit is $5 and an unknown chat starts at zero', async () => {
    const l = await fresh();
    expect(l.view('nope')).toMatchObject({ spentUsd: 0, limitUsd: 5, allowChat: false });
  });
  it('calls before init() refuse', async () => {
    const l = new MediaLedger({ homeRoot: home });
    await expect(l.reserve('c1', 0.1, 'a')).rejects.toThrow(/not loaded/i);
    await expect(l.setAllowChat('c1', true)).rejects.toThrow(/not loaded/i);
  });
});

describe('fail closed', () => {
  it('corrupt file with a good .bak recovers from the .bak', async () => {
    const a = await fresh();
    await spend(a, 'c1', 0.5);
    await spend(a, 'c1', 0.5); // second write makes a .bak holding the first
    await fs.writeFile(file, '{ not json');
    const b = await fresh();
    expect(b.view('c1').spentUsd).toBeCloseTo(0.5);
    // and keeps working afterwards
    await spend(b, 'c1', 0.25);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).chats.c1.spentUsd).toBeCloseTo(0.75);
  });
  it('both files corrupt: refuses and leaves both byte-identical', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'garbage-one');
    await fs.writeFile(file + '.bak', 'garbage-two');
    const l = new MediaLedger({ homeRoot: home, lockWaitMs: 300 });
    await expect(l.init()).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe('garbage-one');
    expect(await fs.readFile(file + '.bak', 'utf8')).toBe('garbage-two');
    await expect(l.reserve('c1', 0.1, 'a')).rejects.toThrow();
  });
  it('corrupt file and no .bak refuses', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '[[');
    await expect(new MediaLedger({ homeRoot: home, lockWaitMs: 300 }).init()).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe('[[');
  });
  it('a lock that cannot be taken refuses the call and writes nothing', async () => {
    const l = await fresh();
    await fs.mkdir(file + '.lock'); // someone else holds it (fresh, so not stale)
    await expect(l.reserve('c1', 0.1, 'a')).rejects.toThrow(/lock/i);
    await fs.rm(file + '.lock', { recursive: true });
    expect(l.view('c1').spentUsd).toBe(0);
    const again = await l.reserve('c1', 0.1, 'a');
    expect(again.ok).toBe(true);
  });
  it('.bak holds the previous contents, copied before each write', async () => {
    const l = await fresh();
    await l.setAllowChat('c1', true);
    const before = await fs.readFile(file, 'utf8');
    await l.setAllowChat('c1', false);
    expect(await fs.readFile(file + '.bak', 'utf8')).toBe(before);
  });
});

describe('reserve and the limit', () => {
  it('refuses a reserve that would pass the limit, naming the numbers', async () => {
    const l = await fresh();
    await spend(l, 'c1', 4.5);
    const r = await l.reserve('c1', 0.75, 'a');
    expect(r).toMatchObject({ ok: false, reason: 'limit', limitUsd: 5 });
  });
  it('open (reserved/sent) charges count against the limit', async () => {
    const l = await fresh();
    const a = await l.reserve('c1', 3, 'a');
    expect(a.ok).toBe(true);
    expect((await l.reserve('c1', 3, 'a')).ok).toBe(false);
  });
  it('two ledger instances on one file: parallel reserves near the limit cannot both pass', async () => {
    const a = await fresh({ instanceId: 'A' });
    const b = await fresh({ instanceId: 'B' });
    const [x, y] = await Promise.all([a.reserve('c1', 3, 'a'), b.reserve('c1', 3, 'a')]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
  });
  it('parallel reserves in one instance never fight for the file lock (1 ms wait is enough)', async () => {
    // WHY: this instance's own calls are queued in-process, so none may ever hit the cross-process
    // lock wait; with a 1 ms wait any contention would refuse the call. Load-independent.
    const l = await fresh({ lockWaitMs: 1 });
    const rs = await Promise.all(Array.from({ length: 12 }, () => l.reserve('c1', 0.1, 'a')));
    expect(rs.every((r) => r.ok)).toBe(true);
  });
  it('a lock held by another process still refuses (fails closed) after the bounded wait', async () => {
    const l = await fresh({ lockWaitMs: 150 });
    await fs.mkdir(file + '.lock'); // "another process" holds it, fresh so not stale
    const t0 = Date.now();
    await expect(l.reserve('c1', 1, 'a')).rejects.toThrow(/spending ledger lock/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    await fs.rm(file + '.lock', { recursive: true });
    expect((await l.reserve('c1', 1, 'a')).ok).toBe(true); // queue not wedged by the refusal
  });
  it('many parallel reserves in one instance admit only what fits', async () => {
    const l = await fresh();
    const rs = await Promise.all(Array.from({ length: 8 }, () => l.reserve('c1', 1, 'a')));
    expect(rs.filter((r) => r.ok)).toHaveLength(5);
  });
});

describe('charge states', () => {
  it('reserved → sent → settled adds the real cost', async () => {
    const l = await fresh();
    const r = await l.reserve('c1', 0.5, 'a');
    if (!r.ok) throw new Error();
    expect(l.view('c1').charges[0].state).toBe('reserved');
    await l.markSent('c1', r.chargeId);
    expect(l.view('c1').charges[0].state).toBe('sent');
    await l.settle('c1', r.chargeId, 0.4);
    expect(l.view('c1').spentUsd).toBeCloseTo(0.4);
    expect(l.view('c1').charges[0].state).toBe('settled');
  });
  it('release frees the reservation without spending (from reserved and from sent)', async () => {
    const l = await fresh();
    const a = await l.reserve('c1', 2, 'a'); const b = await l.reserve('c1', 2, 'a');
    if (!a.ok || !b.ok) throw new Error();
    await l.markSent('c1', b.chargeId);
    await l.release('c1', a.chargeId);
    await l.release('c1', b.chargeId);
    expect(l.view('c1').spentUsd).toBe(0);
    expect((await l.reserve('c1', 5, 'a')).ok).toBe(true);
  });
  it('unconfirmed keeps the estimate in the total, only from sent; Clear removes it', async () => {
    const l = await fresh();
    const r = await l.reserve('c1', 0.3, 'a');
    if (!r.ok) throw new Error();
    await expect(l.markUnconfirmed('c1', r.chargeId)).rejects.toThrow(/sent/);
    await l.markSent('c1', r.chargeId);
    await l.markUnconfirmed('c1', r.chargeId);
    expect(l.view('c1').spentUsd).toBeCloseTo(0.3);
    expect(l.view('c1').charges[0].state).toBe('unconfirmed');
    await l.clearUnconfirmed('c1', r.chargeId);
    expect(l.view('c1').spentUsd).toBe(0);
    expect(l.view('c1').charges).toHaveLength(0);
  });
  it('illegal transitions throw (settle from reserved, double settle, sent twice)', async () => {
    const l = await fresh();
    const r = await l.reserve('c1', 0.3, 'a');
    if (!r.ok) throw new Error();
    await expect(l.settle('c1', r.chargeId, 0.3)).rejects.toThrow();
    await l.markSent('c1', r.chargeId);
    await expect(l.markSent('c1', r.chargeId)).rejects.toThrow();
    await l.settle('c1', r.chargeId, 0.3);
    await expect(l.settle('c1', r.chargeId, 0.3)).rejects.toThrow();
    await expect(l.release('c1', r.chargeId)).rejects.toThrow();
  });
});

describe('owners and the startup sweep', () => {
  it('a sweep by one instance does not touch the other instance\'s live charge', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111, isPidAlive: () => true });
    const r = await a.reserve('c1', 1, 'a');
    if (!r.ok) throw new Error();
    await a.markSent('c1', r.chargeId);
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: () => true });
    expect(JSON.parse(await fs.readFile(file, 'utf8')).chats.c1.charges[0].state).toBe('sent');
    expect(b.view('c1').charges[0].state).toBe('sent');
  });
  it('a dead owner\'s reserved is released and its sent becomes unconfirmed', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111 });
    const r1 = await a.reserve('c1', 1, 'a'); const r2 = await a.reserve('c1', 1, 'a');
    if (!r1.ok || !r2.ok) throw new Error();
    await a.markSent('c1', r2.chargeId);
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: (pid) => pid !== 1111 });
    const v = b.view('c1');
    expect(v.charges.map((c) => c.state)).toEqual(['unconfirmed']);
    expect(v.spentUsd).toBeCloseTo(1);
  });
  it('a dead owner\'s job is adopted by the new owner; a live owner\'s is not', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111 });
    const r = await a.reserve('c1', 2, 'a');
    if (!r.ok) throw new Error();
    await a.markSent('c1', r.chargeId);
    await a.putJob('c1', { id: 'j1', chargeId: r.chargeId, account: 'a', estimate: 2 });
    const live = await fresh({ instanceId: 'L', pid: 3333, isPidAlive: () => true });
    expect(await live.adoptOrphanJobs()).toEqual([]);
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: (pid) => pid !== 1111 });
    // the job's charge is not marked unconfirmed by the sweep: the job will settle it
    expect(b.view('c1').charges[0].state).toBe('sent');
    const adopted = await b.adoptOrphanJobs();
    expect(adopted.map((j) => j.id)).toEqual(['j1']);
    expect(adopted[0].owner.instanceId).toBe('B');
  });
});

describe('chat keys and aliases', () => {
  it('alias carry on /clear: spend, clear, spend, restart, resume post-clear id → one entry', async () => {
    const l = await fresh();
    // first id seen is the key
    const k1 = resolveChatKey({ event: 'session-start', claudeId: 'cc-1', currentKey: null, aliases: l.aliases() });
    expect(k1.chatKey).toBe('cc-1');
    await spend(l, k1.chatKey!, 1);
    const k2 = resolveChatKey({ event: 'session-start', claudeId: 'cc-2', source: 'clear', currentKey: 'cc-1', aliases: l.aliases() });
    expect(k2).toMatchObject({ chatKey: 'cc-1', alias: { claudeId: 'cc-2', chatKey: 'cc-1' } });
    await l.setAlias(k2.alias!.claudeId, k2.alias!.chatKey);
    await spend(l, 'cc-1', 1);
    const re = await fresh();
    const k3 = resolveChatKey({ event: 'spawn', claudeId: 'cc-2', aliases: re.aliases() });
    expect(k3.chatKey).toBe('cc-1');
    expect(re.view(k3.chatKey!).spentUsd).toBeCloseTo(2);
  });
  it('in-session /resume onto another conversation does not inherit or alias', () => {
    const r = resolveChatKey({ event: 'session-start', claudeId: 'cc-9', source: 'resume', currentKey: 'cc-1', aliases: {} });
    expect(r.chatKey).toBe('cc-1');
    expect(r.alias).toBeUndefined();
  });
  it('missing source: aliases only when the new transcript is empty, warns otherwise', () => {
    const empty = resolveChatKey({ event: 'session-start', claudeId: 'cc-2', currentKey: 'cc-1', aliases: {}, transcriptEmpty: true });
    expect(empty.alias).toEqual({ claudeId: 'cc-2', chatKey: 'cc-1' });
    const full = resolveChatKey({ event: 'session-start', claudeId: 'cc-2', source: 'weird', currentKey: 'cc-1', aliases: {}, transcriptEmpty: false });
    expect(full.alias).toBeUndefined();
    expect(full.warning).toBeTruthy();
  });
  it('a fresh chat with no Claude id yet is unresolved (the call refuses)', () => {
    expect(resolveChatKey({ event: 'spawn', aliases: {} }).chatKey).toBeNull();
  });
  it('a spawn resuming an unseen id keys on that id (starts at $5)', () => {
    expect(resolveChatKey({ event: 'spawn', claudeId: 'cc-7', aliases: {} }).chatKey).toBe('cc-7');
  });
  it('aliases survive a restart (write is awaited)', async () => {
    const l = await fresh();
    await l.setAlias('cc-2', 'cc-1');
    expect((await fresh()).aliases()).toEqual({ 'cc-2': 'cc-1' });
  });
});

describe('limits, bounce, files, pruning', () => {
  it('limitOptions: the next 10 whole-dollar $5 multiples above max(spent+open, limit)', async () => {
    const l = await fresh();
    expect(l.limitOptions('c1')).toEqual([10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
    await spend(l, 'c1', 4.8);
    await l.reserve('c1', 0.1, 'a');
    expect(l.limitOptions('c1')[0]).toBe(10);
    await l.setLimit('c1', 10, l.limitOptions('c1'));
    expect(l.limitOptions('c1')[0]).toBe(15);
  });
  it('setLimit accepts only a value from the offered list the ask stored', async () => {
    const l = await fresh();
    await spend(l, 'c1', 4.8);
    const offered = l.limitOptions('c1');
    await expect(l.setLimit('c1', 500, offered)).rejects.toThrow(/offered/);
    await expect(l.setLimit('c1', 7, offered)).rejects.toThrow();
    await expect(l.setLimit('c1', 12.5, [12.5])).rejects.toThrow(); // whole dollars only
    await expect(l.setLimit('c1', 5, [5])).rejects.toThrow(); // not above the current limit
    await expect(l.setLimit('c1', 4, [4])).rejects.toThrow();
    await l.setLimit('c1', 30, offered); // several steps up is legitimate (dropdown)
    expect(l.view('c1').limitUsd).toBe(30);
  });
  it('stores the bounce uuid per chat', async () => {
    const l = await fresh();
    await l.setBounce('c1', 'u-1');
    expect((await fresh()).view('c1').bounceUuid).toBe('u-1');
  });
  it('clearAllAllowChat resets Allow for this chat (the not-surviving-restart choice)', async () => {
    const l = await fresh();
    await l.setAllowChat('c1', true); await l.setAllowChat('c2', true);
    await l.clearAllAllowChat();
    expect(l.view('c1').allowChat).toBe(false);
    expect(l.view('c2').allowChat).toBe(false);
  });
  it('prunes idle spend entries after 180 days but keeps the files index and busy chats', async () => {
    let now = Date.UTC(2026, 0, 1);
    const l = await fresh({ now: () => now });
    await spend(l, 'old', 1);
    await l.recordFile('m_1', { path: '/x/a.png', kind: 'picture', chatKey: 'old' });
    const open = await l.reserve('busy', 1, 'a'); // pending: never pruned
    if (!open.ok) throw new Error();
    await l.setAlias('cc-2', 'old');
    now += 181 * 86_400_000;
    const later = await fresh({ now: () => now, isPidAlive: () => true, instanceId: l.instanceId });
    expect(later.view('old').spentUsd).toBe(0); // gone → default
    expect(later.view('busy').charges).toHaveLength(1);
    expect(later.fileInfo('m_1')).toEqual({ path: '/x/a.png', kind: 'picture', chatKey: 'old' });
    expect(later.aliases()['cc-2']).toBeUndefined();
  });
  it('does not prune an entry used within 180 days', async () => {
    let now = Date.UTC(2026, 0, 1);
    const l = await fresh({ now: () => now });
    await spend(l, 'c1', 1);
    now += 100 * 86_400_000;
    expect((await fresh({ now: () => now })).view('c1').spentUsd).toBe(1);
  });
});

describe('money amounts are validated', () => {
  it.each([NaN, -1, Infinity, -Infinity])('reserve rejects estimate %s before the limit check', async (bad) => {
    const l = await fresh();
    await expect(l.reserve('c1', bad, 'a')).rejects.toThrow(/amount/i);
    expect(l.view('c1').charges).toHaveLength(0);
  });
  it.each([NaN, -1, Infinity])('settle rejects cost %s and leaves the charge sent', async (bad) => {
    const l = await fresh();
    const r = await l.reserve('c1', 1, 'a'); if (!r.ok) throw new Error();
    await l.markSent('c1', r.chargeId);
    await expect(l.settle('c1', r.chargeId, bad)).rejects.toThrow(/amount/i);
    expect(l.view('c1').charges[0].state).toBe('sent');
    expect(l.view('c1').spentUsd).toBe(0);
  });
  it.each([NaN, -1, Infinity])('putJob rejects estimate %s', async (bad) => {
    const l = await fresh();
    const r = await l.reserve('c1', 1, 'a'); if (!r.ok) throw new Error();
    await expect(l.putJob('c1', { id: 'j', chargeId: r.chargeId, account: 'a', estimate: bad })).rejects.toThrow(/amount/i);
  });
});

describe('file versions and recovery', () => {
  it('a newer-version file is refused and neither file is touched', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const newer = JSON.stringify({ v: 2, chats: {} });
    await fs.writeFile(file, newer);
    await fs.writeFile(file + '.bak', '{"v":1,"chats":{}}');
    await expect(new MediaLedger({ homeRoot: home, lockWaitMs: 300 }).init()).rejects.toThrow(/newer version/);
    expect(await fs.readFile(file, 'utf8')).toBe(newer);
    expect(await fs.readFile(file + '.bak', 'utf8')).toBe('{"v":1,"chats":{}}');
    expect((await fs.readdir(path.dirname(file))).filter((f) => f.includes('.corrupt-'))).toEqual([]);
  });
  it('recovering from .bak first saves the corrupt main file as .corrupt-<ts>, leaving .bak alone', async () => {
    const a = await fresh();
    await spend(a, 'c1', 0.5); await spend(a, 'c1', 0.5);
    const bakBefore = await fs.readFile(file + '.bak', 'utf8');
    await fs.writeFile(file, '{ torn');
    await fresh();
    const saved = (await fs.readdir(path.dirname(file))).filter((f) => f.startsWith('media-spend.json.corrupt-'));
    expect(saved).toHaveLength(1);
    expect(await fs.readFile(path.join(path.dirname(file), saved[0]), 'utf8')).toBe('{ torn');
    expect(await fs.readFile(file + '.bak', 'utf8')).toBe(bakBefore);
  });
  it('a file whose charges are malformed is treated as corrupt (not trusted)', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const bad = (charge: any) => JSON.stringify({ v: 1, aliases: {}, files: {}, chats: { c1: { spentUsd: 0, limitUsd: 5, allowChat: false, bounceUuid: null, jobs: [], lastActiveAt: 1, charges: [charge] } } });
    const owner = { instanceId: 'x', pid: 1, startedAt: 1 };
    for (const c of [
      { id: 5, estimate: 1, state: 'sent', account: 'a', owner, at: 1 },
      { id: 'x', estimate: -1, state: 'sent', account: 'a', owner, at: 1 },
      { id: 'x', estimate: 1, state: 'weird', account: 'a', owner, at: 1 },
      { id: 'x', estimate: 1, state: 'sent', account: 'a', at: 1 },
    ]) {
      await fs.writeFile(file, bad(c));
      await expect(new MediaLedger({ homeRoot: home, lockWaitMs: 300 }).init()).rejects.toThrow();
    }
  });
  it('a missing lastActiveAt defaults to now, so the entry is not pruned at once', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ v: 1, aliases: {}, files: {}, chats: { c1: { spentUsd: 2, limitUsd: 5, allowChat: false, bounceUuid: null, charges: [], jobs: [] } } }));
    expect((await fresh()).view('c1').spentUsd).toBe(2);
  });
});

describe('owner liveness', () => {
  it('a reused pid (same pid, different start time) reads as dead', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111, startedAt: 1_000_000 });
    const r = await a.reserve('c1', 1, 'a'); if (!r.ok) throw new Error();
    await a.markSent('c1', r.chargeId);
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: () => true, pidStartTime: async () => 1_000_000 + 3_600_000 });
    expect(b.view('c1').charges[0].state).toBe('unconfirmed');
  });
  it('the same pid with the same start time is still alive', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111, startedAt: 1_000_000 });
    const r = await a.reserve('c1', 1, 'a'); if (!r.ok) throw new Error();
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: () => true, pidStartTime: async () => 1_000_500 });
    expect(b.view('c1').charges[0].state).toBe('reserved');
  });
  it('a reserve refused for the limit re-runs the dead-owner sweep and then succeeds', async () => {
    let dead = false;
    const a = await fresh({ instanceId: 'A', pid: 1111 });
    const r = await a.reserve('c1', 4, 'a'); if (!r.ok) throw new Error();
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: (p) => !(dead && p === 1111) });
    expect((await b.reserve('c1', 3, 'a')).ok).toBe(false); // A is alive: its 4 is open
    dead = true; // A dies after B's init
    expect((await b.reserve('c1', 3, 'a')).ok).toBe(true); // reserved charge released by the re-sweep
  });
});

describe('entries, backups and stale copies', () => {
  it('writes .bak through a temp file (no .bak.tmp left behind)', async () => {
    const l = await fresh();
    await l.setAllowChat('c1', true); await l.setAllowChat('c1', false);
    expect((await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
  it('mutations on an unknown chat do not create an entry', async () => {
    const l = await fresh();
    await expect(l.markSent('ghost', 'ch_x')).rejects.toThrow();
    await expect(l.release('ghost', 'ch_x')).rejects.toThrow();
    await expect(l.putJob('ghost', { id: 'j', chargeId: 'ch_x', account: 'a', estimate: 1 })).rejects.toThrow();
    await l.setAllowChat('ghost', false);
    await l.setBounce('ghost', null);
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"chats":{}}')).chats)).toEqual([]);
  });
  it('a refused reserve creates no entry either', async () => {
    const l = await fresh();
    expect((await l.reserve('ghost', 6, 'a')).ok).toBe(false);
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"chats":{}}')).chats)).toEqual([]);
  });
  it('a sent charge is released only by an explicit call, never by a sweep', async () => {
    const a = await fresh({ instanceId: 'A', pid: 1111 });
    const r = await a.reserve('c1', 1, 'a'); if (!r.ok) throw new Error();
    await a.markSent('c1', r.chargeId);
    const b = await fresh({ instanceId: 'B', pid: 2222, isPidAlive: () => true });
    await b.reserve('c1', 1, 'a'); await b.init();
    expect(b.view('c1').charges.find((c) => c.id === r.chargeId)?.state).toBe('sent');
    await a.release('c1', r.chargeId); // only the caller who knows nothing was billed
    expect(a.view('c1').charges.find((c) => c.id === r.chargeId)).toBeUndefined();
  });
  it('a stale in-memory copy never decides: A reserve sees B\'s spend', async () => {
    const a = await fresh({ instanceId: 'A' });
    const b = await fresh({ instanceId: 'B' });
    await spend(b, 'c1', 4);
    expect(a.view('c1').spentUsd).toBe(0); // A's display copy is stale
    expect((await a.reserve('c1', 3, 'a')).ok).toBe(false);
    expect(a.view('c1').spentUsd).toBe(4); // and refreshed from the mutation
  });
});
