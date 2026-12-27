// desktop/tests/sync-dot-state.test.ts
import { describe, it, expect } from 'vitest';
import { syncPillFor, syncDotFor, findSpaceFor, lastSyncedLabel, latestUnresolvedError, deriveSyncBoxState, oversizeNotice, type SyncStatusData } from '../src/renderer/components/sync-dot-state';

const status = (over: Partial<SyncStatusData> = {}): SyncStatusData => ({
  enabled: true,
  spaces: [
    { id: 'personal', root: 'C:\\Users\\x\\YouCoded\\Personal' },
    { id: 'project:budget-app', root: 'C:\\Users\\x\\YouCoded\\Projects\\budget-app' },
  ],
  recentEvents: [],
  ...over,
});

describe('findSpaceFor', () => {
  it('matches a folder to its space by normalized root (slashes + case)', () => {
    expect(findSpaceFor('c:/users/x/youcoded/projects/budget-app/', status())?.id).toBe('project:budget-app');
  });
  it('returns null for a folder with no space', () => {
    expect(findSpaceFor('C:\\Users\\x\\elsewhere', status())).toBeNull();
  });
});

describe('the chip every project has', () => {
  const root = '/p/notes';
  const space = (extra: Record<string, unknown>) => status({ spaces: [{ id: 'project:notes', root, state: 'active', kind: 'project', remote: null, ...extra }] as never });
  it('says "Only on this device" for one that never left it, with Sync on or off', () => {
    expect(syncPillFor('/elsewhere', status())?.short).toBe('Only on this device');
    expect(syncPillFor(root, { ...space({}), enabled: false })?.short).toBe('Only on this device');
  });
  it('does not say it for a project that may have copies elsewhere', () => {
    expect(syncPillFor(root, space({ state: 'stopped' }))?.short).toBe('Sync paused');
    expect(syncPillFor(root, { ...space({ remote: 'r' }), enabled: false })?.short).toBe('Sync off');
  });
});

describe('syncDotFor', () => {
  it('returns null when status is unavailable (no dot rendered)', () => {
    expect(syncDotFor('C:\\anything', null)).toBeNull();
  });
  it('gray "Only on this computer" for unmanaged folders', () => {
    expect(syncDotFor('C:\\Users\\x\\elsewhere', status())?.color).toBe('gray');
  });
  it('gray with the sync-off wording for managed folders while Sync is off', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({ enabled: false }));
    expect(d?.color).toBe('gray');
    expect(d?.label).toBeTruthy();
  });
  it('gray states give different reasons, and the error reason differs from the healthy one', () => {
    const managed = 'C:\\Users\\x\\YouCoded\\Projects\\budget-app';
    const unmanaged = syncDotFor('C:\\Users\\x\\elsewhere', status())?.label;
    const off = syncDotFor(managed, status({ enabled: false }))?.label;
    const s = status();
    s.spaces = s.spaces.map((sp) => sp.id === 'project:budget-app' ? { ...sp, state: 'stopped' as const } : sp);
    const stopped = syncDotFor(managed, s)?.label;
    const err = syncDotFor(managed, status({ recentEvents: [{ type: 'error', spaceId: 'project:budget-app' }] }))?.label;
    const green = syncDotFor(managed, status())?.label;
    expect(new Set([unmanaged, off, stopped]).size).toBe(3);
    expect(err).toBeTruthy();
    expect(err).not.toBe(green);
  });
  it('red when the space\'s LATEST event is an error', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({
      recentEvents: [
        { type: 'synced', spaceId: 'project:budget-app' },
        { type: 'error', spaceId: 'project:budget-app' },
      ],
    }));
    expect(d?.color).toBe('red');
  });
  it('green when a later synced event supersedes an earlier error', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({
      recentEvents: [
        { type: 'error', spaceId: 'project:budget-app' },
        { type: 'synced', spaceId: 'project:budget-app' },
      ],
    }));
    expect(d?.color).toBe('green');
  });
  it('a stopped project says so, never that it is only here, even while Sync is on', () => {
    const s = status();
    s.spaces = s.spaces.map((sp) =>
      sp.id === 'project:budget-app' ? { ...sp, state: 'stopped' as const } : sp);
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', s);
    expect(d?.color).toBe('gray');
  });
  it('ignores other spaces\' events', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({
      recentEvents: [{ type: 'error', spaceId: 'project:other' }],
    }));
    expect(d?.color).toBe('green');
  });
  it('stays green when a large-history "notice" fires right after a synced event (no false red dot)', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({
      recentEvents: [
        { type: 'synced', spaceId: 'project:budget-app' },
        { type: 'notice', spaceId: 'project:budget-app', message: 'Sync history for project:budget-app is large (512 MB). Sync still works normally.' },
      ],
    }));
    expect(d?.color).toBe('green');
  });
  it('a notice does not mask an underlying error (error still wins the dot)', () => {
    const d = syncDotFor('C:\\Users\\x\\YouCoded\\Projects\\budget-app', status({
      recentEvents: [
        { type: 'error', spaceId: 'project:budget-app' },
        { type: 'notice', spaceId: 'project:budget-app', message: 'large' },
      ],
    }));
    expect(d?.color).toBe('red');
  });
});

describe('latestUnresolvedError', () => {
  it('returns null when status is unavailable', () => {
    expect(latestUnresolvedError(null)).toBeNull();
  });
  it('returns null when no error has ever fired', () => {
    expect(latestUnresolvedError(status({
      recentEvents: [{ type: 'synced', spaceId: 'personal' }],
    }))).toBeNull();
  });
  it('surfaces an error that no later synced has superseded', () => {
    const e = latestUnresolvedError(status({
      recentEvents: [
        { type: 'synced', spaceId: 'personal' },
        { type: 'error', spaceId: 'personal', message: 'EPERM: operation not permitted, watch' },
      ],
    }));
    expect(e?.message).toMatch(/EPERM/);
  });
  it('clears a transient error once the SAME space syncs successfully after it', () => {
    // The reported bug: a one-off watcher EPERM kept the panel red ("Couldn't
    // sync") for ~50 events while syncs succeeded every 2 minutes behind it.
    expect(latestUnresolvedError(status({
      recentEvents: [
        { type: 'error', spaceId: 'personal', message: 'EPERM: operation not permitted, watch' },
        { type: 'synced', spaceId: 'personal' },
      ],
    }))).toBeNull();
  });
  it('does NOT let another space\'s success clear an error (per-space, not global)', () => {
    const e = latestUnresolvedError(status({
      recentEvents: [
        { type: 'error', spaceId: 'project:budget-app', message: 'real breakage' },
        { type: 'synced', spaceId: 'personal' },
      ],
    }));
    expect(e?.message).toBe('real breakage');
    expect(e?.spaceId).toBe('project:budget-app');
  });
  it('keeps surfacing a genuinely broken sync that re-errors every cycle', () => {
    const e = latestUnresolvedError(status({
      recentEvents: [
        { type: 'error', spaceId: 'personal', message: 'auth failed' },
        { type: 'synced', spaceId: 'personal' },
        { type: 'error', spaceId: 'personal', message: 'auth failed' },
      ],
    }));
    expect(e?.message).toBe('auth failed');
  });
  it('ignores a notice landing after the error (a notice is not a success)', () => {
    const e = latestUnresolvedError(status({
      recentEvents: [
        { type: 'error', spaceId: 'personal', message: 'boom' },
        { type: 'notice', spaceId: 'personal', message: 'history is large' },
      ],
    }));
    expect(e?.message).toBe('boom');
  });
});

describe('lastSyncedLabel', () => {
  const NOW = 1_800_000_000_000;
  it('formats the latest synced event\'s timestamp relatively', () => {
    const s = status({ recentEvents: [{ type: 'synced', spaceId: 'project:budget-app', at: NOW - 2 * 60_000 }] });
    expect(lastSyncedLabel('project:budget-app', s, NOW)).toMatch(/\b2\b.*minutes/);
  });
  it('ignores an offline cycle (contacted:false) — "just now" must mean GitHub was reached', () => {
    const s = status({ recentEvents: [
      { type: 'synced', spaceId: 'project:budget-app', at: NOW - 3 * 60 * 60_000, contacted: true },
      { type: 'synced', spaceId: 'project:budget-app', at: NOW - 5_000, contacted: false },
    ] });
    // Uses the older, contacted timestamp: not "just now" and not empty.
    const label = lastSyncedLabel('project:budget-app', s, NOW);
    expect(label).not.toBeNull();
    expect(label).not.toBe('just now');
    expect(label).toMatch(/\b3\b/);
  });
  it('returns null when no synced event carries a timestamp', () => {
    const s = status({ recentEvents: [{ type: 'synced', spaceId: 'project:budget-app' }] });
    expect(lastSyncedLabel('project:budget-app', s, NOW)).toBeNull();
  });
  // WHY kept: these are computed time buckets; a boundary slip would say "just now" for stale syncs or "1 minutes".
  const at = (ago: number) => lastSyncedLabel('project:budget-app', status({ recentEvents: [{ type: 'synced', spaceId: 'project:budget-app', at: NOW - ago }] }), NOW);
  it('under a minute is "just now"', () => {
    expect(at(5_000)).toBe('just now');
  });
  it('uses singular for exactly one minute / one hour and plural for three hours', () => {
    expect(at(60_000)).toMatch(/^1 minute(?!s)/);
    expect(at(60 * 60_000)).toMatch(/^1 hour(?!s)/);
    expect(at(3 * 60 * 60_000)).toMatch(/^3 hours/);
  });
});

// ---- deriveSyncBoxState -------------
// Green is evidence-gated: a device that never pushed or pulled is not "All synced".

describe('deriveSyncBoxState', () => {
  const spaces = (over: Partial<SyncStatusData['spaces'][number]>[] = []) => ([
    { id: 'personal', root: '/p', kind: 'personal' as const, remote: 'https://github.com/u/youcoded-sync-personal.git', lastSyncAt: 1_800_000_000_000 },
    { id: 'project:x', root: '/x', kind: 'project' as const, remote: 'https://github.com/u/r.git', lastSyncAt: 1_800_000_000_000 },
  ].map((s, i) => ({ ...s, ...(over[i] ?? {}) })));
  const base = { pendingEnable: false, enabled: true, hasError: false, githubUnauthed: false, syncing: false };

  it('THE VM PIN: provisioned but never-synced Personal is hydrating, never synced', () => {
    expect(deriveSyncBoxState({ ...base, spaces: spaces([{ lastSyncAt: null }]) })).toBe('hydrating');
  });

  it('a space with no provisioned remote reads as setup, never synced', () => {
    expect(deriveSyncBoxState({ ...base, spaces: spaces([{ remote: null, lastSyncAt: null }]) })).toBe('setup');
  });

  it('an unresolved error wins over everything while enabled', () => {
    expect(deriveSyncBoxState({ ...base, hasError: true, spaces: spaces([{ remote: null, lastSyncAt: null }]) })).toBe('error');
  });

  // A retry in flight must win over the error it is retrying, or the retry is invisible.
  it('a retry in flight shows syncing, not the error it is retrying', () => {
    expect(deriveSyncBoxState({ ...base, hasError: true, syncing: true, spaces: spaces() })).toBe('syncing');
  });

  it('green only with full evidence: all provisioned + Personal has synced', () => {
    expect(deriveSyncBoxState({ ...base, spaces: spaces() })).toBe('synced');
    expect(deriveSyncBoxState({ ...base, syncing: true, spaces: spaces() })).toBe('syncing');
  });

  it('a stopped project without a remote does not block green (tombstones are inert)', () => {
    expect(deriveSyncBoxState({ ...base, spaces: spaces([{}, { state: 'stopped', remote: null, lastSyncAt: null }]) })).toBe('synced');
  });

  it('a just-created project that has not synced yet does NOT flip the box to hydrating', () => {
    // createProject deliberately waits for the first file change / poll —
    // hydration gating is scoped to Personal (the first-sync long pole).
    expect(deriveSyncBoxState({ ...base, spaces: spaces([{}, { lastSyncAt: null }]) })).toBe('synced');
  });

  it('empty spaces while enabled is still setup (enable round-trip not landed)', () => {
    expect(deriveSyncBoxState({ ...base, spaces: [] })).toBe('setup');
  });

  it('disabled ladder: pending enable → setup; error+unauthed → waiting-github; else off', () => {
    expect(deriveSyncBoxState({ ...base, enabled: false, pendingEnable: true, spaces: [] })).toBe('setup');
    expect(deriveSyncBoxState({ ...base, enabled: false, hasError: true, githubUnauthed: true, spaces: [] })).toBe('waiting-github');
    expect(deriveSyncBoxState({ ...base, enabled: false, hasError: true, spaces: [] })).toBe('off');
    expect(deriveSyncBoxState({ ...base, enabled: false, spaces: [] })).toBe('off');
  });

  it('older payloads without kind/remote/lastSyncAt degrade to setup, not a crash or green', () => {
    expect(deriveSyncBoxState({ ...base, spaces: [{ id: 'personal', root: '/p' }] })).toBe('setup');
  });
});

describe('oversizeNotice', () => {
  const status = (files: string[], oversizeLimitMb?: number): SyncStatusData =>
    ({ enabled: true, spaces: [], recentEvents: [], oversize: [{ spaceId: 'personal', files }], oversizeLimitMb });

  it('says nothing when no file is over the limit, or the host sends no list', () => {
    expect(oversizeNotice(status([]))).toBeNull();
    expect(oversizeNotice({ enabled: true, spaces: [], recentEvents: [] })).toBeNull();
    expect(oversizeNotice(null)).toBeNull();
  });

  it('names conversations as conversations, counted across / and \\ paths, with the limit when given', () => {
    const one = oversizeNotice(status(['Conversations/claude/transcripts/p/a.jsonl'], 50))!;
    expect(one.header).toMatch(/^1 /);
    expect(one.header).toMatch(/conversation/);
    expect(one.header).not.toMatch(/conversations/);
    expect(one.body).toContain('50');
    const two = oversizeNotice(status(['Conversations/a.jsonl', 'Conversations\\b.jsonl'], 50))!;
    expect(two.header).toMatch(/^2 /);
    expect(two.header).toMatch(/conversations/);
    expect(two.header).not.toBe(one.header);
  });

  it('calls a mix of anything else files, and omits a limit it was not told', () => {
    const mixed = oversizeNotice(status(['Conversations/a.jsonl', 'video.mp4']))!;
    expect(mixed.header).toMatch(/^2 /);
    expect(mixed.header).toMatch(/files/);
    expect(mixed.header).not.toMatch(/conversation/);
    expect(mixed.body).not.toMatch(/\d/);
  });
});

describe('a shared project that keeps failing to save here', () => {
  it('shows the problem mark even when GitHub sync is off or never held the folder', () => {
    const status = { enabled: false, spaces: [], recentEvents: [], failing: [{ folder: '/home/me/Budget', why: 'disk full' }] };
    expect(syncPillFor('/home/me/Budget', status)?.short).toBe('Sync problem');
    expect(syncPillFor('/home/me/Budget', { ...status, failing: [] })?.short).not.toBe('Sync problem');
  });
});

describe('a project kept in step between the person\'s own devices', () => {
  const root = 'C:\\Users\\x\\YouCoded\\Projects\\shared';
  const mesh = [{ id: 'project:shared', kind: 'project' as const, root, state: 'active' as const, mesh: true as const }];

  it('reads Synced, with GitHub sync off or on, and is found so Stop syncing is offered', () => {
    for (const enabled of [false, true]) {
      const st = status({ enabled, mesh });
      expect(syncPillFor(root, st)).toMatchObject({ short: 'Synced', tone: 'ok' });
      expect(findSpaceFor(root, st)?.id).toBe('project:shared');
    }
  });

  it('a failing save still outranks it', () => {
    expect(syncPillFor(root, status({ mesh, failing: [{ folder: root, why: 'no room' }] }))?.short).toBe('Sync problem');
  });

  it('is not one of GitHub\'s spaces, so it never reads there as a half-finished set-up', () => {
    const st = status({ mesh });
    expect(st.spaces.map((s) => s.id)).not.toContain('project:shared');
  });
});

// The same words as a lone device's project; from the device list, so no message has to arrive.
describe('a project kept in step between devices, with no other device left', () => {
  const root = '/p/notes';
  const held = (alone: boolean) => status({ enabled: false, devicesSync: true, alone, spaces: [], mesh: [{ id: 'project:notes', kind: 'project', root, mesh: true }], waiting: [{ folder: root, device: '' }] });
  it('says Only on this device, with nothing to press and nothing to wait for', () => {
    expect(syncDotFor(root, held(true))).toEqual({ color: 'gray', label: 'Only on this device', home: true });
    expect(syncPillFor(root, held(true))?.short).toBe('Only on this device');
  });
  it('still says Waiting or Synced while there is another device', () => {
    expect(syncPillFor(root, held(false))?.short).toBe('Waiting');
    expect(syncPillFor(root, { ...held(false), waiting: [] })?.short).toBe('Synced');
  });
});
