// The bounded reader behind the preview pane, both lanes: never reads outside the allowed folders,
// never presents a subagent transcript as a conversation, never reads a whole large file for its last
// page, and returns the same events as the chat's own pager (transcript-page.ts).
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containedTranscriptPath, readTranscriptSlice, type ReadDeps } from '../src/main/chatsearch-index/transcript-reader';
import { readTranscriptPage, PAGE_TURNS } from '../src/main/transcript-page';
import { COPY, previewSessionKey } from '../src/shared/chatsearch-refs';
import type { TranscriptEvent } from '../src/shared/types';

const FX = path.join(__dirname, 'fixtures', 'chatsearch');
const read = (n: string) => fs.readFileSync(path.join(FX, n), 'utf8');
const ID = 'a3f2aaaa-0000-4000-8000-000000000000';
const MIRROR_LINE = '{"type":"user","uuid":"z","promptId":"p","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"MIRROR"}}';
const userTexts = (events: TranscriptEvent[]) => events.filter((e) => e.type === 'user-message').map((e) => e.data.text);

describe('containedTranscriptPath', () => {
  it('accepts a real file under a root; refuses traversal, foreign roots, a look-alike root, and a symlink escaping the root', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-out-'));
    fs.writeFileSync(path.join(root, 'ok.jsonl'), '');
    fs.writeFileSync(path.join(outside, 'secret.jsonl'), '');
    fs.symlinkSync(path.join(outside, 'secret.jsonl'), path.join(root, 'link.jsonl'));
    expect(await containedTranscriptPath(path.join(root, 'ok.jsonl'), [root])).toBe(fs.realpathSync(path.join(root, 'ok.jsonl')));
    expect(await containedTranscriptPath(path.join(root, '..', path.basename(outside), 'secret.jsonl'), [root])).toBeNull();
    expect(await containedTranscriptPath(path.join(outside, 'secret.jsonl'), [root])).toBeNull();
    // A symlink INSIDE the root pointing out of it is the interesting case:
    // the string check passes and only realpath catches it.
    expect(await containedTranscriptPath(path.join(root, 'link.jsonl'), [root])).toBeNull();
    // The `path.sep` check: a sibling `<root>-evil` must not pass. It has to EXIST, or realpath refuses
    // first and this asserts nothing.
    fs.mkdirSync(root + '-evil');
    fs.writeFileSync(path.join(root + '-evil', 'x.jsonl'), '');
    expect(await containedTranscriptPath(path.join(root + '-evil', 'x.jsonl'), [root])).toBeNull();
  });
});

describe('readTranscriptSlice', () => {
  function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-read-'));
    const local = path.join(root, 'local');
    const space = path.join(root, 'space');
    fs.mkdirSync(path.join(local, 'slug'), { recursive: true });
    fs.mkdirSync(space, { recursive: true });
    return { local, space };
  }
  const depsFor = (
    local: string, space: string,
    entry: { transcriptPath: string; tombstone: boolean } | null,
    localPath: string | null,
  ): ReadDeps => ({ entryFor: () => entry, localPathFor: () => localPath, roots: [local, space], cache: new Map() });

  it('refuses an id that is not a session uuid', async () => {
    const { local, space } = setup();
    expect(await readTranscriptSlice({ provider: 'claude', id: '../x' }, depsFor(local, space, null, null)))
      .toEqual({ ok: false, error: COPY.errNotAnId });
  });

  it('says so when the id is not in the index at all', async () => {
    const { local, space } = setup();
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, null, null)))
      .toEqual({ ok: false, error: COPY.errNotIndexed });
  });

  it('prefers the local transcript over the mirror', async () => {
    const { local, space } = setup();
    fs.writeFileSync(path.join(local, 'slug', `${ID}.jsonl`), read('claude-session.jsonl'));
    fs.writeFileSync(path.join(space, `${ID}.jsonl`), MIRROR_LINE + "\n");
    const r = await readTranscriptSlice(
      { provider: 'claude', id: ID },
      depsFor(local, space, { transcriptPath: path.join(space, `${ID}.jsonl`), tombstone: false }, path.join(local, 'slug', `${ID}.jsonl`)),
    );
    expect(r.ok && userTexts(r.events)[0]).toBe('Fix the timeout');
  });

  it('falls back to the mirror when local is absent', async () => {
    const { local, space } = setup();
    fs.writeFileSync(path.join(space, `${ID}.jsonl`), MIRROR_LINE + "\n");
    const r = await readTranscriptSlice(
      { provider: 'claude', id: ID },
      depsFor(local, space, { transcriptPath: path.join(space, `${ID}.jsonl`), tombstone: false }, path.join(local, 'slug', `${ID}.jsonl`)),
    );
    expect(r.ok && userTexts(r.events)[0]).toBe('MIRROR');
  });

  it('says the transcript is gone for a tombstone, and surfaces the real fs error otherwise', async () => {
    const { local, space } = setup();
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: path.join(space, 'x.jsonl'), tombstone: true }, null)))
      .toEqual({ ok: false, error: COPY.previewTombstone });
    // Not a guess: whatever the filesystem actually said, verbatim.
    const missing = await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: path.join(space, 'nope.jsonl'), tombstone: false }, null));
    expect(!missing.ok && missing.error).toMatch(/ENOENT/);
  });

  it('refuses a subagent transcript by path segment and by content', async () => {
    const { local, space } = setup();
    fs.mkdirSync(path.join(local, 'slug', ID, 'subagents'), { recursive: true });
    const p = path.join(local, 'slug', ID, 'subagents', 'agent-1.jsonl');
    fs.writeFileSync(p, read('subagent.jsonl'));
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null)))
      .toEqual({ ok: false, error: COPY.errNotAConversation });
    // Same refusal with nothing in the path to give it away — the content has
    // to be enough on its own.
    const flat = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(flat, read('subagent.jsonl'));
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: flat, tombstone: false }, null)))
      .toEqual({ ok: false, error: COPY.errNotAConversation });
  });

  it('refuses a native specialist transcript — the lane equivalent of a subagent', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('native-specialist.jsonl'));
    expect(await readTranscriptSlice({ provider: 'native', id: ID }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null)))
      .toEqual({ ok: false, error: COPY.errNotAConversation });
  });

  it('reads an ordinary native session as its own events, re-keyed to the preview', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('native-session.jsonl'));
    const r = await readTranscriptSlice({ provider: 'native', id: ID }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null));
    if (!r.ok) throw new Error(r.error);
    // The header line is not an event; every event line is, tools included.
    expect(r.events.map((e) => e.type)).toEqual(['user-message', 'assistant-text', 'tool-use', 'tool-result', 'assistant-text', 'turn-complete']);
    // Keyed to the preview, never to the id the session had when it was live —
    // a preview must not be mistaken for a running session.
    expect(new Set(r.events.map((e) => e.sessionId))).toEqual(new Set([previewSessionKey(ID)]));
    expect(r.hasMore).toBe(false);
  });

  it('refuses a path outside every root even when the index names it', async () => {
    const { local, space } = setup();
    // The decoy has to EXIST, or the reader reports ENOENT instead of the refusal under test.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-outside-'));
    const secret = path.join(outside, 'secret.jsonl');
    fs.writeFileSync(secret, read('claude-session.jsonl'));
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: secret, tombstone: false }, null)))
      .toEqual({ ok: false, error: COPY.errOutsideRoots });
  });

  it('reports the filesystem error when the index names a path that is not there at all', async () => {
    // The other half of the pair above: absent is not the same as forbidden,
    // and the reader must not word one as the other.
    const { local, space } = setup();
    const gone = await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: path.join(space, 'nowhere', 'x.jsonl'), tombstone: false }, null));
    expect(!gone.ok && gone.error).toMatch(/ENOENT/);
  });

  it('returns exactly the events the chat pager returns for the same file — background lines never become the user speaking', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('claude-session.jsonl'));
    const r = await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null));
    if (!r.ok) throw new Error(r.error);
    const chat = await readTranscriptPage({ jsonlPath: fs.realpathSync(p), sessionId: previewSessionKey(ID), endOffset: null });
    // Timestamps of CC tool results are stamped at parse time; compare the rest.
    const strip = (evs: TranscriptEvent[]) => evs.map(({ timestamp: _t, ...e }) => e);
    expect(strip(r.events)).toEqual(strip(chat.events));
    // The fixture's `isMeta` line (the harness talking to itself) is not a message.
    expect(userTexts(r.events)).toEqual(['Fix the timeout', 'thanks']);
    // And the tools are there, not "2 tools — not shown".
    expect(r.events.filter((e) => e.type === 'tool-use').map((e) => e.data.toolName)).toEqual(['Read', 'Edit']);
  });

  // A conversation shaped like a real one: runs of tool calls between the
  // turns, and non-ASCII text so a character/byte mix-up in the offsets would
  // land a cursor mid-line.
  function longClaude(turns: number, pad = 300): string {
    const lines: string[] = [];
    for (let i = 0; i < turns; i++) {
      lines.push(JSON.stringify({ type: 'user', uuid: `u${i}`, promptId: `p${i}`, timestamp: '2026-07-26T00:00:00Z', message: { role: 'user', content: `ask ${i} — naïve ✓` } }));
      for (let t = 0; t < i % 4; t++) {
        lines.push(JSON.stringify({ type: 'assistant', uuid: `t${i}-${t}`, timestamp: '2026-07-26T00:00:00Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: `x${i}-${t}`, name: 'Bash', input: { command: 'x'.repeat(pad) } }] } }));
        lines.push(JSON.stringify({ type: 'user', uuid: `r${i}-${t}`, timestamp: '2026-07-26T00:00:00Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `x${i}-${t}`, content: 'ok' }] } }));
      }
      lines.push(JSON.stringify({ type: 'assistant', uuid: `a${i}`, timestamp: '2026-07-26T00:00:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `reply ${i}` }] } }));
    }
    return lines.join('\n') + '\n';
  }

  function longNative(turns: number): string {
    const lines = [JSON.stringify({ v: 1, sessionId: 'n1', harnessId: 'assistant', cwd: '/p', createdAt: 1 })];
    for (let i = 0; i < turns; i++) {
      lines.push(JSON.stringify({ type: 'user-message', sessionId: 'n1', uuid: `nu${i}`, timestamp: i, data: { text: `ask ${i} — naïve ✓` } }));
      lines.push(JSON.stringify({ type: 'tool-use', sessionId: 'n1', uuid: `nt${i}`, timestamp: i, data: { toolUseId: `x${i}`, toolName: 'Bash', toolInput: {} } }));
      lines.push(JSON.stringify({ type: 'assistant-text', sessionId: 'n1', uuid: `na${i}`, timestamp: i, data: { text: `reply ${i}` } }));
    }
    return lines.join('\n') + '\n';
  }

  for (const provider of ['claude', 'native'] as const) {
    it(`pages a ${provider} conversation back to the start with no turn lost or repeated`, async () => {
      const { local, space } = setup();
      const p = path.join(space, `${ID}.jsonl`);
      const turns = PAGE_TURNS * 2 + 7;
      fs.writeFileSync(p, provider === 'claude' ? longClaude(turns) : longNative(turns));
      const deps = depsFor(local, space, { transcriptPath: p, tombstone: false }, null);
      let all: string[] = [];
      let before: number | undefined;
      let pages = 0;
      for (; pages < 10; pages++) {
        const r = await readTranscriptSlice({ provider, id: ID, ...(before === undefined ? {} : { before }) }, deps);
        if (!r.ok) throw new Error(r.error);
        all = [...userTexts(r.events) as string[], ...all];
        if (!r.hasMore) break;
        before = r.cursor!.offset;
      }
      expect(pages).toBe(2); // three pages: 30 + 30 + 7 turns
      expect(all).toEqual(Array.from({ length: turns }, (_, i) => `ask ${i} — naïve ✓`));
    });
  }

  it('shows only the newest page of a large file, not the file', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, longClaude(4000));
    expect(fs.statSync(p).size).toBeGreaterThan(2 * 1024 * 1024);
    const r = await readTranscriptSlice({ provider: 'claude', id: ID }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null));
    if (!r.ok) throw new Error(r.error);
    expect(userTexts(r.events)).toHaveLength(PAGE_TURNS);
    expect(userTexts(r.events).at(-1)).toBe('ask 3999 — naïve ✓');
    expect(r.hasMore).toBe(true);
  });

  it('answers before: 0 with an empty last page instead of the newest one', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('claude-session.jsonl'));
    const r = await readTranscriptSlice({ provider: 'claude', id: ID, before: 0 }, depsFor(local, space, { transcriptPath: p, tombstone: false }, null));
    expect(r).toEqual({ ok: true, events: [], cursor: null, hasMore: false });
  });

  it('answers an unchanged page from memory — hovering then clicking reads the file once', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('claude-session.jsonl'));
    const deps = depsFor(local, space, { transcriptPath: p, tombstone: false }, null);
    const first = await readTranscriptSlice({ provider: 'claude', id: ID }, deps);
    expect(first.ok).toBe(true);
    // The same object back is the proof nothing was re-read or re-parsed.
    expect(await readTranscriptSlice({ provider: 'claude', id: ID }, deps)).toBe(first);
  });

  it('does not remember a page whose file would not open', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('claude-session.jsonl'));
    const deps = depsFor(local, space, { transcriptPath: p, tombstone: false }, null);
    const real = fs.promises.open.bind(fs.promises);
    // The first open reads the file's head; the second is the page itself.
    let calls = 0;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((...a: Parameters<typeof real>) => {
      if (++calls === 2) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      return real(...a);
    }) as typeof fs.promises.open);
    await readTranscriptSlice({ provider: 'claude', id: ID }, deps);
    spy.mockRestore();
    const again = await readTranscriptSlice({ provider: 'claude', id: ID }, deps);
    expect(again.ok && userTexts(again.events)).toHaveLength(2);
  });

  it('re-reads when the file has changed since it was cached', async () => {
    const { local, space } = setup();
    const p = path.join(space, `${ID}.jsonl`);
    fs.writeFileSync(p, read('claude-session.jsonl'));
    const deps = depsFor(local, space, { transcriptPath: p, tombstone: false }, null);
    const first = await readTranscriptSlice({ provider: 'claude', id: ID }, deps);
    expect(first.ok && userTexts(first.events)).toHaveLength(2);
    fs.writeFileSync(p, read('claude-session.jsonl')
      + '\n{"type":"user","uuid":"u9","promptId":"p9","timestamp":"2026-07-26T00:00:20Z","message":{"role":"user","content":"one more"}}\n');
    const second = await readTranscriptSlice({ provider: 'claude', id: ID }, deps);
    expect(second.ok && userTexts(second.events).at(-1)).toBe('one more');
  });
});
