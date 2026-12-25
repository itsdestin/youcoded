import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createArtifactToolUseTracker } from '../../src/renderer/state/artifact-tool-use-tracker';
import { ev, malformedEv } from '../helpers/transcript-events';

/** Opening a conversation replays its transcript through this handler, ~1,000 tool calls at once: appends
 *  go out per event (main dedupes on toolUseId) and the drawer refresh runs ONCE per session. */

const ROOT = '/home/u/proj';

function toolUse(i: number, opts: { tool?: string; path?: string; sessionId?: string; toolUseId?: string } = {}) {
  return ev('tool-use', {
    toolName: opts.tool ?? 'Edit',
    toolUseId: opts.toolUseId ?? `toolu_${i}`,
    toolInput: { file_path: opts.path ?? `${ROOT}/src/file${i % 20}.ts` },
  }, { sessionId: opts.sessionId ?? 'sess-1', uuid: `u${i}`, timestamp: Date.now() });
}

function sendUse(toolUseId: string, files: string[], sessionId = 'sess-1') {
  return ev('tool-use', { toolName: 'SendUserFile', toolUseId, toolInput: { files, status: 'normal' } },
    { sessionId, uuid: `u-${toolUseId}`, timestamp: Date.now() });
}
function toolResult(toolUseId: string, opts: { isError?: boolean; sessionId?: string } = {}) {
  return ev('tool-result', { toolUseId, toolResult: 'x', isError: opts.isError ?? false },
    { sessionId: opts.sessionId ?? 'sess-1', uuid: `r-${toolUseId}`, timestamp: Date.now() });
}

/** A call and its successful answer: a change is recorded only once it happened. */
function ran(tracker: { handle: (e: ReturnType<typeof ev>) => void }, i: number, opts: Parameters<typeof toolUse>[1] = {}) {
  tracker.handle(toolUse(i, opts));
  tracker.handle(toolResult(opts.toolUseId ?? `toolu_${i}`, { sessionId: opts.sessionId }));
}

function makeTracker(overrides: Partial<Parameters<typeof createArtifactToolUseTracker>[0]> = {}) {
  const appendVersion = vi.fn().mockResolvedValue({ ok: true });
  const listSession = vi.fn().mockResolvedValue({ ok: true, artifacts: [{ id: 'a1' }] });
  const onSessionArtifacts = vi.fn();
  const tracker = createArtifactToolUseTracker({
    getSessions: () => [{ id: 'sess-1', cwd: ROOT }, { id: 'sess-2', cwd: ROOT }],
    getSessionArtifacts: () => [],
    appendVersion,
    listSession,
    onSessionArtifacts,
    refreshDelayMs: 250,
    log: () => {},
    ...overrides,
  });
  return { tracker, appendVersion, listSession, onSessionArtifacts };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('artifact tool-use tracker', () => {
  it('a 1,000-event replay burst refreshes the session drawer ONCE, not 1,000 times', async () => {
    const { tracker, appendVersion, listSession, onSessionArtifacts } = makeTracker();
    for (let i = 0; i < 1000; i++) ran(tracker, i);
    // Every event still records its version (main coalesces those)...
    expect(appendVersion).toHaveBeenCalledTimes(1000);
    // ...but the drawer refresh waits for the burst to settle.
    await vi.advanceTimersByTimeAsync(0);
    expect(listSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(1);
    expect(listSession).toHaveBeenCalledWith('sess-1', ROOT);
    expect(onSessionArtifacts).toHaveBeenCalledWith('sess-1', [{ id: 'a1' }]);
  });

  it('a comment left on a file lists that file; only Word and Excel count as changed', () => {
    const { tracker, appendVersion } = makeTracker();
    const comment = (id: string, toolName: string, path: string) => {
      tracker.handle(ev('tool-use', { toolName, toolUseId: id, toolInput: { path, text: 'x' } }, { sessionId: 'sess-1', uuid: `u-${id}`, timestamp: Date.now() }));
      tracker.handle(toolResult(id));
    };
    comment('c1', 'AddComment', `${ROOT}/essay.docx`);
    comment('c2', 'mcp__youcoded-doc-comments-4cd5f4f7__ReplyToComment', `${ROOT}/notes.md`);
    comment('c3', 'ReadFileComments', `${ROOT}/other.docx`);
    comment('c4', 'mcp__youcoded-doc-comments-evil__AddComment', `${ROOT}/evil.docx`);
    expect(appendVersion.mock.calls.map((c) => [c[2].path, c[2].type])).toEqual([['essay.docx', 'edit'], ['notes.md', 'read']]);
    // Marked, so the file list can say "commented" and not "edited".
    expect(appendVersion.mock.calls.map((c) => c[2].comment)).toEqual([true, undefined]);
  });

  it('every append carries the transcript toolUseId — the replay-dedupe key main uses', () => {
    const { tracker, appendVersion } = makeTracker();
    ran(tracker, 1, { tool: 'Write', toolUseId: 'toolu_abc' });
    expect(appendVersion).toHaveBeenCalledWith(ROOT, 'sess-1', expect.objectContaining({
      type: 'create',
      toolUseId: 'toolu_abc',
      author: 'agent',
    }));
  });

  it('refreshes each session separately when a burst spans two sessions', async () => {
    const { tracker, listSession } = makeTracker();
    for (let i = 0; i < 20; i++) ran(tracker, i, { sessionId: i % 2 ? 'sess-1' : 'sess-2' });
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(2);
    expect(listSession.mock.calls.map((c) => c[0]).sort()).toEqual(['sess-1', 'sess-2']);
  });

  it('a steady trickle refreshes again after each quiet period (debounce, not throttle-once)', async () => {
    const { tracker, listSession } = makeTracker();
    ran(tracker, 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(1);
    ran(tracker, 2);
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(2);
  });

  it('a failed append still schedules the refresh (the drawer must not go stale on one error)', async () => {
    const { tracker, listSession } = makeTracker({ appendVersion: vi.fn().mockRejectedValue(new Error('nope')) });
    ran(tracker, 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(1);
  });

  it('dispose() cancels a pending refresh and ignores later events', async () => {
    const { tracker, appendVersion, listSession } = makeTracker();
    ran(tracker, 1);
    tracker.dispose();
    ran(tracker, 2);
    await vi.advanceTimersByTimeAsync(300);
    expect(appendVersion).toHaveBeenCalledTimes(1);
    expect(listSession).not.toHaveBeenCalled();
  });

  // A refresh in flight when a tab closes must not reload it; a conversation resumed under the same id must
  // still load.
  it('a refresh that lands after its tab closed is dropped; a resumed tab with the same id still loads', async () => {
    let sessions = [{ id: 'sess-1', cwd: ROOT }];
    const { tracker, listSession, onSessionArtifacts } = makeTracker({ getSessions: () => sessions });
    ran(tracker, 1);
    sessions = []; // the tab closes before the debounced refresh runs
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledTimes(1);
    expect(onSessionArtifacts).not.toHaveBeenCalled();

    sessions = [{ id: 'sess-1', cwd: ROOT }]; // resumed, same id
    ran(tracker, 2);
    await vi.advanceTimersByTimeAsync(300);
    expect(onSessionArtifacts).toHaveBeenCalledWith('sess-1', [{ id: 'a1' }]);
  });

  describe('what is tracked (unchanged behaviour, now pinned)', () => {
    it('ignores non-tool events, untracked tools, and events for unknown sessions', () => {
      const { tracker, appendVersion } = makeTracker();
      // Deliberately malformed (no uuid, no text): a screen must ignore, not throw.
      tracker.handle(malformedEv('assistant-text', {}, { sessionId: 'sess-1' }));
      tracker.handle(toolUse(1, { tool: 'Bash' }));
      tracker.handle(toolUse(2, { sessionId: 'nope' }));
      expect(appendVersion).not.toHaveBeenCalled();
    });

    it('tracks Read only for documents, and only the first read of a doc per session', () => {
      const { tracker, appendVersion } = makeTracker({
        getSessionArtifacts: () => [{ kind: 'internal', path: 'docs/known.md' }],
      });
      tracker.handle(toolUse(1, { tool: 'Read', path: `${ROOT}/src/code.ts` }));      // code read: not tracked
      tracker.handle(toolUse(2, { tool: 'Read', path: `${ROOT}/docs/known.md` }));    // already known: skipped
      tracker.handle(toolUse(3, { tool: 'Read', path: `${ROOT}/docs/new.md` }));      // first read of a doc
      expect(appendVersion).toHaveBeenCalledTimes(1);
      expect(appendVersion).toHaveBeenCalledWith(ROOT, 'sess-1', expect.objectContaining({ type: 'read', path: 'docs/new.md' }));
    });

    it('maps Write → create and Edit/MultiEdit → edit', () => {
      const { tracker, appendVersion } = makeTracker();
      ran(tracker, 1, { tool: 'Write' });
      ran(tracker, 2, { tool: 'Edit' });
      ran(tracker, 3, { tool: 'MultiEdit' });
      expect(appendVersion.mock.calls.map((c) => c[2].type)).toEqual(['create', 'edit', 'edit']);
    });
  });

  it.each(['Write', 'Edit', 'MultiEdit'])('%s is listed only once it worked: a refused or failed one leaves no trace', (tool) => {
    const { tracker, appendVersion } = makeTracker();
    tracker.handle(toolUse(1, { tool, toolUseId: 'refused', path: `${ROOT}/never.md` }));
    expect(appendVersion).not.toHaveBeenCalled();
    tracker.handle(toolResult('refused', { isError: true }));
    tracker.handle(toolResult('refused'));
    expect(appendVersion).not.toHaveBeenCalled();
  });

  it('MakeDocument is recorded as a new file only once it worked', () => {
    const { tracker, appendVersion } = makeTracker();
    tracker.handle(toolUse(1, { tool: 'MakeDocument', toolUseId: 'bad', path: 'bad.docx' }));
    tracker.handle(toolUse(2, { tool: 'MakeDocument', toolUseId: 'good', path: 'budget.xlsx' }));
    expect(appendVersion).not.toHaveBeenCalled();
    tracker.handle(toolResult('bad', { isError: true }));
    tracker.handle(toolResult('good'));
    expect(appendVersion).toHaveBeenCalledTimes(1);
    expect(appendVersion).toHaveBeenCalledWith(ROOT, 'sess-1', expect.objectContaining({ path: 'budget.xlsx', type: 'create', toolUseId: 'good' }));
  });

  describe('SendUserFile → delivered versions', () => {
    it('records nothing on the call and one delivered version per file on the successful result', () => {
      const { tracker, appendVersion } = makeTracker();
      tracker.handle(sendUse('toolu_s', [`${ROOT}/docs/report.md`, '/tmp/chart.png']));
      expect(appendVersion).not.toHaveBeenCalled();           // the file is not confirmed yet
      tracker.handle(toolResult('toolu_s'));
      expect(appendVersion).toHaveBeenCalledTimes(2);
      expect(appendVersion).toHaveBeenCalledWith(ROOT, 'sess-1', expect.objectContaining({
        type: 'delivered', author: 'agent', toolUseId: 'toolu_s', kind: 'internal', path: 'docs/report.md',
      }));
      expect(appendVersion).toHaveBeenCalledWith(ROOT, 'sess-1', expect.objectContaining({
        type: 'delivered', author: 'agent', toolUseId: 'toolu_s', kind: 'external', absolutePath: '/tmp/chart.png',
      }));
    });

    it('an error result drops the pending call — no ghost record for a typo’d path', () => {
      const { tracker, appendVersion } = makeTracker();
      tracker.handle(sendUse('toolu_bad', [`${ROOT}/docs/missing.md`]));
      tracker.handle(toolResult('toolu_bad', { isError: true }));
      tracker.handle(toolResult('toolu_bad'));                 // a late duplicate must not revive it
      expect(appendVersion).not.toHaveBeenCalled();
    });

    it('a result with no pending SendUserFile call is ignored', () => {
      const { tracker, appendVersion } = makeTracker();
      tracker.handle(toolResult('toolu_unknown'));
      expect(appendVersion).not.toHaveBeenCalled();
    });

    it('refreshes the drawer ONCE after a multi-file delivery', async () => {
      // Each file's append gets its own promise, resolved one at a time: with instant mocks a once-per-file
      // implementation also debounces to one listSession call.
      // GAP_MS must stay > REFRESH_DELAY_MS, or the test silently goes blind again.
      const REFRESH_DELAY_MS = 50;
      const GAP_MS = 100;
      const resolvers: Array<() => void> = [];
      const appendVersion = vi.fn(() => new Promise((resolve) => {
        resolvers.push(() => resolve({ ok: true }));
      }));
      const { tracker, listSession } = makeTracker({ appendVersion, refreshDelayMs: REFRESH_DELAY_MS });

      tracker.handle(sendUse('toolu_s', [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`]));
      tracker.handle(toolResult('toolu_s'));
      expect(resolvers).toHaveLength(3); // one appendVersion call queued per file

      resolvers[0]();
      await vi.advanceTimersByTimeAsync(GAP_MS);
      resolvers[1]();
      await vi.advanceTimersByTimeAsync(GAP_MS);
      resolvers[2]();
      await vi.advanceTimersByTimeAsync(GAP_MS);

      expect(listSession).toHaveBeenCalledTimes(1);
    });
  });
});

describe('what a call did to the files', () => {
  it.each([
    ['Overwrote soup.md (4 chars).', 'edit'],
    ['The file /home/u/proj/soup.md has been updated successfully.', 'edit'],
    ['Created soup.md (4 chars).', 'create'],
    ['File created successfully at: /home/u/proj/soup.md', 'create'],
  ])('records a Write answered "%s" as %s', (answer, type) => {
    const { tracker, appendVersion } = makeTracker();
    tracker.handle(toolUse(1, { tool: 'Write', path: `${ROOT}/soup.md`, toolUseId: 'w1' }));
    tracker.handle(ev('tool-result', { toolUseId: 'w1', toolResult: answer, isError: false }, { sessionId: 'sess-1', uuid: 'r', timestamp: Date.now() }));
    expect(appendVersion.mock.calls[0][2].type).toBe(type);
  });

  it('re-lists after a command, which raises no file event', async () => {
    const { tracker, listSession, appendVersion } = makeTracker();
    tracker.handle(ev('tool-use', { toolName: 'Bash', toolUseId: 'b1', toolInput: { command: 'rm a' } }, { sessionId: 'sess-1', uuid: 'u', timestamp: Date.now() }));
    tracker.handle(toolResult('b1', { isError: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(listSession).toHaveBeenCalledWith('sess-1', ROOT);
    expect(appendVersion).not.toHaveBeenCalled();
  });
});
