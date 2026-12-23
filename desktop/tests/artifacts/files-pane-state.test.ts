// The Files pane's per-chat state (artifactReducer): which file is open, the drawer, a tapped file name that is still
// being looked up, a conversation preview, the git review view, and freeing a chat's state when its tab closes.
import { describe, expect, it } from 'vitest';
import { initialArtifactState, artifactReducer } from '../../src/renderer/state/artifact-tracker';
import type { ArtifactRecord } from '../../src/shared/artifacts/types';

const rec = (over: Partial<ArtifactRecord>): ArtifactRecord => ({
  id: 'art_1', path: 'a.md', kind: 'internal', absolutePath: null, lastModified: 'now', status: 'active',
  versions: [{ id: 'v1', ts: 'now', sessionId: 's1', type: 'create', author: 'agent' }], comments: [], tags: [], ...over,
});
const sampleArtifact = rec({});
/** Apply actions in order from `from`. */
const run = (from: any, ...actions: any[]) => actions.reduce((s, a) => artifactReducer(s, a), from);
const loaded = (sessionId: string, ...artifacts: ArtifactRecord[]) => ({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts });
const open = (sessionId: string, artifactId: string) => ({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId });

describe('a file list refresh while a file is open', () => {
  // A file opened straight from a chat path is a discovered record keyed by its relative path; the session list does not
  // hold it until something records it.
  const discovered = rec({ id: 'docs/plan.md', path: 'docs/plan.md', versions: [], discovered: true } as any);
  const tracked = rec({ id: 'art_9', path: 'docs/plan.md' });
  const other = rec({ id: 'art_2', path: 'other.md' });
  const opened = (r: ArtifactRecord) => run(initialArtifactState, { type: 'SESSION_ARTIFACT_UPSERTED', sessionId: 's1', artifact: r }, open('s1', r.id));

  it('never orphans the open file: it stays, follows its new id, and a late refresh cannot drop a just-delivered file', () => {
    let s = run(opened(discovered), loaded('s1', other));
    expect(s.activeArtifactBySession['s1']).toBe('docs/plan.md');
    expect(s.sessionArtifacts['s1'].map((a: any) => a.id)).toEqual(['art_2', 'docs/plan.md']);
    // The assistant's first write gives the file a permanent id; the selection follows.
    s = run(opened(discovered), loaded('s1', other, tracked));
    expect(s.activeArtifactBySession['s1']).toBe('art_9');
    expect(s.sessionArtifacts['s1'].map((a: any) => a.id)).toEqual(['art_2', 'art_9']);
    // A refresh that started before a delivered file existed lands after it was selected.
    const delivered = rec({ id: 'art_new', path: 'out/report.html' });
    s = run(opened(delivered), loaded('s1', other));
    expect(s.activeArtifactBySession['s1']).toBe('art_new');
    expect(s.sessionArtifacts['s1'].some((a: any) => a.id === 'art_new')).toBe(true);
  });

  it('is a plain replacement when nothing is open or the open file is still listed', () => {
    const idle = run(initialArtifactState, { type: 'SESSION_ARTIFACT_UPSERTED', sessionId: 's1', artifact: discovered }, loaded('s1', other));
    expect(idle.sessionArtifacts['s1']).toEqual([other]);
    const s = run(opened(tracked), loaded('s1', tracked, other));
    expect(s.activeArtifactBySession['s1']).toBe('art_9');
    expect(s.sessionArtifacts['s1']).toEqual([tracked, other]);
  });

  it('lets go of a file another window removed, but never swaps an outside file for a same-named one', () => {
    let s = run(initialArtifactState, loaded('s1', tracked, other), open('s1', 'art_9'), loaded('s1', other));
    expect(s.sessionArtifacts['s1'].map((a: any) => a.id)).toEqual(['art_2']);
    const mine = rec({ id: 'ext_A', kind: 'external', path: 'plan.md', absolutePath: '/a/plan.md' });
    const theirs = rec({ id: 'ext_B', kind: 'external', path: 'plan.md', absolutePath: '/b/plan.md' });
    s = run(initialArtifactState, loaded('s1', mine), open('s1', 'ext_A'), loaded('s1', theirs));
    expect(s.activeArtifactBySession['s1']).toBe('ext_A');
  });
});

describe('tapping a file name in chat', () => {
  it('shows the name as pending for that chat only, and every way the lookup ends clears it', () => {
    const started = run(initialArtifactState, { type: 'PILL_RESOLVE_STARTED', sessionId: 's1', name: 'CLAUDE.md' });
    expect(started.pillPending['s1']).toBe('CLAUDE.md');
    expect(started.pillPending['s2']).toBeUndefined();
    for (const end of [
      open('s1', 'a1'),
      { type: 'PILL_RESOLVE_FAILED', sessionId: 's1', message: 'x' },
      { type: 'DRAWER_CLOSED', sessionId: 's1' },
      { type: 'PILL_ERROR_CLEARED', sessionId: 's1' },
    ]) expect(artifactReducer(started, end as any).pillPending['s1'], end.type).toBeNull();
    // Starting a lookup does not close the file already open.
    expect(run(initialArtifactState, open('s1', 'a1'), { type: 'PILL_RESOLVE_STARTED', sessionId: 's1', name: 'x.md' }).activeArtifactBySession['s1']).toBe('a1');
  });

  it('a failed lookup leaves a per-chat note that opening a file, dismissing it or closing the drawer clears', () => {
    const failed = { type: 'PILL_RESOLVE_FAILED', sessionId: 's1', message: 'nope' };
    expect(run(initialArtifactState, failed).pillError['s1']).toBe('nope');
    for (const clear of [open('s1', 'a1'), { type: 'PILL_ERROR_CLEARED', sessionId: 's1' }, { type: 'DRAWER_CLOSED', sessionId: 's1' }]) {
      expect(run(initialArtifactState, failed, clear).pillError['s1'], clear.type).toBeNull();
    }
  });
});

describe('the drawer, the open file, a conversation preview and the git review view', () => {
  it('each is kept per chat: opening or clearing one chat never disturbs another', () => {
    let s = run(initialArtifactState, { type: 'DRAWER_OPENED', sessionId: 'a' }, open('a', 'art_1'), open('b', 'art_2'));
    expect(s.drawerOpenBySession['a']).toBe(true);
    expect(s.drawerOpenBySession['b']).toBeUndefined();
    s = run(s, { type: 'DRAWER_OPENED', sessionId: 'b' }, { type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: 'a' });
    expect(s.drawerOpenBySession['a']).toBe(true);
    expect(s.activeArtifactBySession['a']).toBeNull();
    expect(s.activeArtifactBySession['b']).toBe('art_2');
    s = run(s, { type: 'DRAWER_CLOSED', sessionId: 'b' });
    expect(s.drawerOpenBySession['b']).toBe(false);
    expect(s.activeArtifactBySession['b']).toBeNull();
    expect(s.drawerOpenBySession['a']).toBe(true);
  });

  it('a file and a conversation preview exclude each other, closing clears both, and the references list has no repeats', () => {
    const S = 'sess';
    const prev = { type: 'SESSION_PREVIEW_SET', sessionId: S, provider: 'claude', id: 'abc', title: 'T' };
    let s = run(initialArtifactState, open(S, 'art1'), prev);
    expect(s.activeArtifactBySession[S]).toBeNull();
    expect(s.activeSessionPreviewBySession[S]).toEqual({ provider: 'claude', id: 'abc', title: 'T' });
    expect(s.drawerOpenBySession[S]).toBe(true);
    s = run(s, open(S, 'art1'));
    expect(s.activeSessionPreviewBySession[S]).toBeNull();
    expect(s.activeArtifactBySession[S]).toBe('art1');
    s = run(s, prev, { type: 'DRAWER_CLOSED', sessionId: S });
    expect(s.activeSessionPreviewBySession[S]).toBeNull();
    expect(s.activeArtifactBySession[S]).toBeNull();
    const ref = { provider: 'claude' as const, id: 'abc', title: 'T', lastActive: 'x' };
    const refd = (r: any) => ({ type: 'SESSION_REFERENCED', sessionId: S, ref: r });
    s = run(initialArtifactState, refd(ref), refd({ ...ref, id: 'def' }), refd(ref));
    expect(s.referencedSessionsBySession[S].map((r: any) => r.id)).toEqual(['abc', 'def']);
  });

  it('git review is per chat; closing the drawer or choosing another file leaves it', () => {
    expect(initialArtifactState.gitReviewBySession).toEqual({});
    const on = run(initialArtifactState, { type: 'GIT_REVIEW_OPENED', sessionId: 's1' });
    expect(on.gitReviewBySession['s1']).toBe(true);
    expect(on.gitReviewBySession['s2']).toBeUndefined();
    expect(run(on, { type: 'GIT_REVIEW_CLOSED', sessionId: 's1' }).gitReviewBySession['s1']).toBe(false);
    expect(run(on, { type: 'DRAWER_CLOSED', sessionId: 's1' }).gitReviewBySession['s1']).toBeFalsy();
    expect(run(on, open('s1', 'a2')).gitReviewBySession['s1']).toBe(false);
  });
});

// Closing a tab must free everything held for it (a day of opening tabs once kept every file list in memory).
describe('closing a chat tab', () => {
  const ref = (id: string) => ({ provider: 'claude' as const, id, title: 'T', lastActive: 'now' });
  const populated = () => {
    let s = initialArtifactState;
    for (const sid of ['gone', 'kept', 'project-view']) {
      s = run(s, loaded(sid, sampleArtifact), { type: 'SET_SESSION_CWD', sessionId: sid, cwd: '/p' },
        { type: 'DRAWER_OPENED', sessionId: sid }, open(sid, 'art_1'), { type: 'GIT_REVIEW_OPENED', sessionId: sid },
        { type: 'PILL_RESOLVE_STARTED', sessionId: sid, name: 'x' }, { type: 'PILL_RESOLVE_FAILED', sessionId: sid, message: 'no' },
        { type: 'SESSION_PREVIEW_SET', sessionId: sid, provider: 'claude', id: 'conv-gone', title: 'T' },
        { type: 'SESSION_REFERENCED', sessionId: sid, ref: ref('conv-gone') });
    }
    return s;
  };
  const PER_SESSION = [
    'sessionArtifacts', 'sessionCwd', 'pillError', 'pillPending', 'drawerOpenBySession',
    'activeArtifactBySession', 'gitReviewBySession', 'activeSessionPreviewBySession', 'referencedSessionsBySession',
  ] as const;

  it('drops that chat from every per-chat record, leaves other chats and Project View alone, and a repeat close wakes no reader', () => {
    const before = populated();
    const s = run(before, { type: 'SESSION_REMOVED', sessionId: 'gone' });
    for (const field of PER_SESSION) {
      expect(Object.keys(s[field]), field).not.toContain('gone');
      expect(s[field]['kept'], field).toBe(before[field]['kept']);
      expect(s[field]['project-view'], field).toBe(before[field]['project-view']);
    }
    // The references list names CONVERSATIONS, not tabs: another tab can still preview the same one.
    expect(s.referencedSessionsBySession['kept'].map((r: any) => r.id)).toEqual(['conv-gone']);
    expect(s.activeSessionPreviewBySession['kept']?.id).toBe('conv-gone');
    expect(run(before, { type: 'SESSION_REMOVED', sessionId: 'never-seen' })).toBe(before);
  });

  it('PER_SESSION is every per-chat record the state has (a new one must be added to the close case)', () => {
    const fields = Object.entries(initialArtifactState).filter(([k, v]) => v && typeof v === 'object' && k !== 'projectArtifacts').map(([k]) => k).sort();
    expect(fields).toEqual([...PER_SESSION].sort());
  });
});
