// @vitest-environment jsdom
// The open-file viewer (ActiveArtifactView + useArtifactContent): what a person sees while a file
// opens, what may be edited, and the guards that stop a save from ever overwriting newer or
// partial text. Everything runs through the real component and hook; only the file bridge
// (window.claude.artifacts) is faked, with reads the test answers by hand so every ordering of
// "answer arrives late" can be staged.
import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { render, act, fireEvent, renderHook, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { ActiveArtifactView, type ActiveArtifactHandle } from '../src/renderer/components/artifact-views/ActiveArtifactView';
import { withLineEndings } from '../src/renderer/components/artifact-views/line-endings';
import { setConnectionMode } from '../src/renderer/platform';
import { useArtifactContent, contentPathFor } from '../src/renderer/components/artifact-views/useArtifactContent';
import { addComment, __resetDocCommentsStoreForTest } from '../src/renderer/state/doc-comments-store';
import { unsavedEditsNow } from '../src/renderer/state/unsaved-editors';
import { takeDraft } from '../src/renderer/components/artifact-views/draft-store';
import { flushRecoveryDrafts, readRecoveryDraft, writeRecoveryDraft } from '../src/renderer/state/draft-recovery';

// WHY: CodeMirror schedules range measurements, but jsdom supplies no range geometry.
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
beforeAll(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});
afterAll(() => {
  for (const [key, descriptor] of [['getClientRects', rangeRects], ['getBoundingClientRect', rangeBounds]] as const) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor);
    else Reflect.deleteProperty(Range.prototype, key);
  }
});
beforeEach(() => { flushRecoveryDrafts(); sessionStorage.clear(); });

const commentLayout = vi.hoisted(() => ({
  narrow: false, expanded: undefined as boolean | undefined, dispatch: undefined as ReturnType<typeof vi.fn> | undefined,
}));
vi.mock('../src/renderer/hooks/use-container-narrow', async (original) => ({
  ...await original<typeof import('../src/renderer/hooks/use-container-narrow')>(),
  useNarrowByRef: () => commentLayout.narrow,
}));
vi.mock('../src/renderer/state/ArtifactContext', async (original) => ({
  ...await original<typeof import('../src/renderer/state/ArtifactContext')>(),
  useArtifactDispatchOptional: () => commentLayout.dispatch,
  useArtifactSelectorOptional: () => commentLayout.expanded,
}));

// ── the fake file bridge ──
// Reads are PARKED until the test answers them (bridge.pending[i]), unless bridge.auto is set, in
// which case each read answers at once with what auto() returns.
type Parked = { resolve: (v: any) => void; reject: (e: any) => void };
const bridge = {
  pending: [] as Parked[],
  auto: null as null | (() => any),
  changed: null as null | ((evt: any) => void),
  subscribes: 0,
  get: vi.fn(),
  save: vi.fn(),
};
function installBridge(extra: Record<string, unknown> = {}) {
  bridge.pending = []; bridge.auto = null; bridge.changed = null; bridge.subscribes = 0;
  bridge.get.mockReset().mockImplementation(() => bridge.auto
    ? Promise.resolve(bridge.auto())
    : new Promise((resolve, reject) => { bridge.pending.push({ resolve, reject }); }));
  bridge.save.mockReset().mockResolvedValue({ ok: true, mtimeMs: 100 });
  (window as any).claude = { artifacts: {
    get: bridge.get, save: bridge.save,
    onChanged: (cb: (evt: any) => void) => { bridge.subscribes++; bridge.changed = cb; return () => {}; },
    ...extra,
  } };
}
beforeEach(() => { installBridge(); vi.spyOn(window, 'confirm').mockReturnValue(true); });

let seq = 0;
const uid = () => `file-${++seq}`; // a draft stash outlives a test, so every test names its own file
const flush = (fn: () => unknown) => act(async () => { await fn(); });
const answer = (i: number, res: any) => flush(() => bridge.pending[i].resolve(res));
const answerLast = (res: any) => flush(() => bridge.pending.at(-1)!.resolve(res));
const fileChanged = (id: string, kind = 'change') => flush(() => bridge.changed!({ projectRoot: '/proj', artifactId: id, kind }));
const textarea = (view: { container: HTMLElement }) => view.container.querySelector('textarea')!;
const type = (view: { container: HTMLElement }, value: string) => fireEvent.change(textarea(view), { target: { value } });
const GONE = /no longer/i;
const LOADING = /loading/i;
const CONFLICT = /changed on disk/i;
const record = (id: string, path = 'notes.md') => ({ id, kind: 'internal', path }) as any;

// A viewer fed straight from props (no read hook): for the edit/save guards.
function mountDirect(over: Record<string, unknown> = {}) {
  const ref = React.createRef<ActiveArtifactHandle>();
  const props = {
    artifact: record(uid()), content: 'hello', projectRoot: '/proj', projectId: 'p1', projectName: 'Proj',
    sessionId: 's1', onContentChange: vi.fn(), ...over,
  } as any;
  const utils = render(<ActiveArtifactView ref={ref} {...props} />);
  return { ref, utils, id: props.artifact.id as string, props };
}

// The real host wiring (SessionDrawer / FilesTab): the hook owns the read, the viewer draws its phases.
function Host({ artifact, root = '/proj', viewerRef, onSnapshot, onDelivery }: {
  artifact: any; root?: string; viewerRef?: React.Ref<ActiveArtifactHandle>;
  onSnapshot?: (v: any) => void; onDelivery?: (res: any) => void;
}) {
  const r = useArtifactContent(root, artifact.id, contentPathFor(artifact));
  React.useLayoutEffect(() => { onSnapshot?.({ content: r.content, contentInfo: r.contentInfo, contentState: r.contentState, retryRead: r.retryRead }); });
  const deliver = React.useCallback((res: any) => { onDelivery?.(res); r.applyDiskRead(res); }, [r.applyDiskRead, onDelivery]);
  return <ActiveArtifactView artifact={artifact} content={r.content} contentInfo={r.contentInfo} contentState={r.contentState}
    onRetryRead={r.retryRead} ref={viewerRef} onDiskRead={deliver} projectRoot={root} projectId="p1" projectName="Proj"
    sessionId="s1" onContentChange={r.setContent} />;
}

describe('opening a file', () => {
  it('shows a quiet loader (never "gone") until the read lands, then the text; a real not-found says gone and recovers when the file returns', async () => {
    const view = render(<Host artifact={record('open-1')} />);
    expect(bridge.get).toHaveBeenCalledTimes(1);
    expect(view.queryByText(GONE)).toBeNull();
    expect(view.getByText(LOADING)).toBeTruthy();

    await answer(0, { ok: true, content: null, orphan: true });
    expect(view.getByText(GONE)).toBeTruthy();
    expect(view.queryByText(LOADING)).toBeNull();

    // The assistant recreates the file: the watcher's refetch must reconcile the phase, not stay stuck.
    await fileChanged('open-1', 'add');
    expect(bridge.get).toHaveBeenCalledTimes(2);
    await answer(1, { ok: true, content: '# Recovered', mtimeMs: 2 });
    expect(await view.findByText('Recovered')).toBeTruthy();
    expect(view.queryByText(GONE)).toBeNull();
  });

  it('switching files returns to loading, and an answer for a file already left never paints into the new one', async () => {
    const view = render(<Host artifact={record('sw-a')} />);
    await answer(0, { ok: true, content: null, orphan: true });
    expect(view.getByText(GONE)).toBeTruthy();
    view.rerender(<Host artifact={record('sw-b', 'other.md')} />);
    expect(view.queryByText(GONE)).toBeNull();
    expect(view.getByText(LOADING)).toBeTruthy();
    view.rerender(<Host artifact={record('sw-c', 'third.md')} />);
    await answer(1, { ok: true, content: '# Hello from b', mtimeMs: 1 }); // b was left before it answered
    expect(view.queryByText('Hello from b')).toBeNull();
    expect(view.getByText(LOADING)).toBeTruthy();
  });

  it.each([
    ['outside-projects', {}, /outside/i],
    ['protected-path', {}, /protected/i],
    ['not-in-home-project', {}, /home/i],
    ['record-unreadable', { code: 'EACCES' }, /EACCES|permission/i],
    ['weird-new-code', {}, /weird-new-code/],
  ])('a refused read (%s) says its own reason, never "gone"', async (error, extra, reason) => {
    const view = render(<Host artifact={record(uid())} />);
    await answer(0, { ok: false, error, ...extra });
    const text = view.container.textContent ?? '';
    expect(text).toMatch(reason);
    expect(text).not.toMatch(GONE);
    expect(text).not.toMatch(/undefined|null/);
    if (error !== 'weird-new-code') expect(text).not.toContain(error); // a known code is put in words, not echoed
    expect(view.getByRole('button', { name: /again/i })).toBeTruthy();
  });

  it('every refusal cause reads differently, a thrown read shows its message, and Try again reads once more', async () => {
    const seen = new Set<string>();
    for (const err of ['outside-projects', 'protected-path', 'not-in-home-project', 'artifact-not-found', 'kept-on-computer']) {
      const view = render(<Host artifact={record(uid())} />);
      await answerLast({ ok: false, error: err });
      seen.add(view.container.textContent ?? '');
      expect(view.container.textContent).not.toContain(err);
      view.unmount();
    }
    expect(seen.size).toBe(5);

    const thrown = render(<Host artifact={record('open-throw')} />);
    await flush(() => bridge.pending.at(-1)!.reject(new Error('EACCES: permission denied')));
    expect(thrown.getByText(/EACCES: permission denied/)).toBeTruthy();
    expect(thrown.queryByText(GONE)).toBeNull();

    await flush(() => fireEvent.click(thrown.getByRole('button', { name: /again/i })));
    await answerLast({ ok: true, content: '# Back now', mtimeMs: 2 });
    expect(await thrown.findByText('Back now')).toBeTruthy();
  });

  it('a viewer whose host passes no read state treats empty content as a missing file', () => {
    const view = render(<ActiveArtifactView artifact={record('legacy')} content={null} projectRoot="/proj"
      projectId="p1" projectName="Proj" sessionId="s1" onContentChange={() => {}} />);
    expect(view.getByText(GONE)).toBeTruthy();
  });
});

describe('which viewer opens which file', () => {
  it.each(['notes.md', 'page.html'])('%s whose bytes turn out binary shows the cannot-preview fallback, not a blank pane or endless loader', async (path) => {
    const view = render(<Host artifact={record(uid(), path)} />);
    await answer(0, { ok: true, content: null, orphan: false, binary: true, sizeBytes: 128 });
    expect(view.getByText(/isn.t text/i)).toBeTruthy();
    expect(view.queryByText(GONE)).toBeNull();
    expect(view.queryByText(/^Loading…$/)).toBeNull();
  });

  it('a picture goes straight to its byte viewer: no text read at all, and a change on disk never turns it into empty text', async () => {
    const id = uid();
    const snapshot = vi.fn();
    const view = render(<Host artifact={record(id, 'shot.png')} onSnapshot={snapshot} />);
    await flush(() => {});
    expect(snapshot.mock.calls.at(-1)![0].contentInfo).toMatchObject({ binary: true }); // holds Edit shut
    expect(bridge.pending).toHaveLength(0);
    expect(view.queryByText(/isn.t text/i)).toBeNull();
    expect(view.getByText(/isn.t available/i)).toBeTruthy(); // the byte viewer mounted (no readBinary in this fake)
    await fileChanged(id);
    expect(bridge.get).not.toHaveBeenCalled();
  });

  it.each([['logo.svg', 'a2'], [undefined, 'a3']])('text is still requested for %s (svg is editable; no path means ask anyway)', async (path, id) => {
    renderHook(() => useArtifactContent('/proj', id, path));
    await waitFor(() => expect(bridge.get).toHaveBeenCalledTimes(1));
  });

  it('a record written through ../ is judged by the host, then read at the location the host named', async () => {
    const rec = { kind: 'external', path: 'shot.png', absolutePath: '../elsewhere/shot.png' };
    expect(contentPathFor(rec)).toBeNull();
    expect(contentPathFor({ ...rec, absolutePath: '/home/u/elsewhere/shot.png' })).toBe('shot.png');
    expect(contentPathFor({ ...rec, absolutePath: 'C:\\u\\shot.png' })).toBe('shot.png');
    expect(contentPathFor({ kind: 'internal', path: 'a/shot.png', absolutePath: null })).toBe('a/shot.png');
    expect(contentPathFor(null)).toBeNull();

    const readBinary = vi.fn(() => new Promise(() => {}));
    installBridge({ readBinary });
    render(<Host artifact={{ id: 'img', ...rec }} />);
    await answer(0, { ok: true, content: null, orphan: false, binary: true, sizeBytes: 3, resolvedPath: '/home/u/notes/shot.png' });
    await waitFor(() => expect(readBinary).toHaveBeenCalledWith('/home/u/notes/shot.png', { raw: true }));
  });

  it('on a phone, a too-large file offers Download for the location the host judged', async () => {
    setConnectionMode('remote');
    try {
      const download = vi.fn().mockResolvedValue({ ok: true });
      installBridge({ download });
      const view = render(<Host artifact={{ id: 'big', kind: 'external', path: 'report.pdf', absolutePath: '../notes/report.pdf' }} />);
      await answer(0, { ok: false, error: 'too-large', sizeBytes: 24e6, limitBytes: 10e6, resolvedPath: '/home/u/notes/report.pdf' });
      await flush(() => fireEvent.click(view.getByRole('button', { name: /download/i })));
      expect(download).toHaveBeenCalledWith('/home/u/notes/report.pdf', { projectRoot: '/proj', artifactId: 'big' });
    } finally { setConnectionMode('local'); }
  });
});

describe('big files that are only partly shown', () => {
  const big = 8.4 * 1024 * 1024;

  it('keeps the real size through the read, shows the banner once, and shows none for a whole file', async () => {
    const view = render(<Host artifact={record('part-1', 'logs/server.log')} />);
    await answer(0, { ok: true, content: 'first chunk\n', orphan: false, binary: false, truncated: true, sizeBytes: big, mtimeMs: 1 });
    expect(view.container.textContent).toMatch(/8\.8/); // the file's real size, not the prefix's
    expect(view.getByRole('button', { name: /whole file/i })).toBeTruthy();

    const whole = render(<Host artifact={record('part-2', 'logs/small.log')} />);
    await answerLast({ ok: true, content: 'all of it\n', binary: false, truncated: false, sizeBytes: 10, mtimeMs: 1 });
    expect(within(whole.container).queryByRole('button', { name: /whole file/i })).toBeNull();
  });

  it('"Load the whole file" says so when a read is refused or rejected, stays quiet when it works', async () => {
    const notices: string[] = [];
    const on = (e: Event) => notices.push((e as CustomEvent).detail.message);
    window.addEventListener('youcoded:notice', on);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const onDiskRead = vi.fn();
      const { utils } = mountDirect({ content: 'PREFIX', contentInfo: { sizeBytes: 9_000_000, truncated: true }, onDiskRead });
      const load = () => fireEvent.click(utils.getByRole('button', { name: /whole file/i }));
      bridge.get.mockResolvedValueOnce({ ok: false, error: 'too big' });
      load();
      await waitFor(() => expect(notices).toHaveLength(1));
      bridge.get.mockRejectedValueOnce(new Error('bridge down'));
      load();
      await waitFor(() => expect(notices).toHaveLength(2));
      bridge.get.mockResolvedValueOnce({ ok: true, content: 'WHOLE', binary: false, truncated: false, sizeBytes: 9_000_000, mtimeMs: 3 });
      load();
      await waitFor(() => expect(onDiskRead).toHaveBeenCalledWith(expect.objectContaining({ content: 'WHOLE' })));
      expect(notices).toHaveLength(2);
      expect(bridge.get).toHaveBeenLastCalledWith('/proj', expect.any(String), { full: true });
    } finally { window.removeEventListener('youcoded:notice', on); }
  });
});

describe('what may be edited', () => {
  // [what, record path, content, contentInfo, editable?, saying why on save?]
  it.each([
    ['still loading (no text yet)', 'notes.md', null, undefined, false, false],
    ['a protected path', '.git/config', '[core]', undefined, false, false],
    ['a binary file', 'notes.md', null, { binary: true }, false, false],
    ['a file served as a prefix', 'logs/server.log', 'first chunk\n', { binary: false, truncated: true, sizeBytes: 8.4 * 1024 * 1024 }, false, true],
    ['a fully loaded file over the cap', 'logs/server.log', 'the whole thing', { binary: false, truncated: false, sizeBytes: 8.4 * 1024 * 1024 }, false, true],
    ['an ordinary code file', 'src/app.ts', 'export {};', undefined, true, false],
  ])('%s', async (_what, path, content, contentInfo, editable, explains) => {
    const { ref, utils } = mountDirect({ artifact: record(uid(), path), content, contentInfo });
    expect(ref.current!.isEditable).toBe(editable);
    expect(ref.current!.dirty).toBe(false);
    if (editable) return;
    // Even straight through the host's handle, a non-editable file is never written, and the button is never silent.
    let ok: boolean | undefined;
    await flush(async () => { ok = await ref.current!.saveEdit(); });
    expect(ok).toBe(false);
    expect(bridge.save).not.toHaveBeenCalled();
    if (explains) expect(within(utils.container).getAllByText(/part of this file/i)).toHaveLength(1);
  });

  it('a file that grows past the cap while open hands the whole read (size included) to the host, even when the text is identical', async () => {
    for (const watched of ['PREFIX', 'same']) {
      const onDiskRead = vi.fn();
      const { utils, id } = mountDirect({ content: 'same', contentInfo: { sizeBytes: 100, binary: false }, onDiskRead });
      bridge.auto = () => ({ ok: true, content: watched, binary: false, truncated: true, sizeBytes: 9_000_000, mtimeMs: 2 });
      await fileChanged(id);
      await waitFor(() => expect(onDiskRead).toHaveBeenCalled());
      expect(onDiskRead.mock.calls[0][0]).toMatchObject({ sizeBytes: 9_000_000, truncated: true });
      utils.unmount();
    }
  });

  it('entering edit mode backs out if the fresh read shows the file is now only a prefix', async () => {
    const onDiskRead = vi.fn();
    const { ref } = mountDirect({ content: 'small', contentInfo: { sizeBytes: 100, binary: false }, onDiskRead });
    bridge.auto = () => ({ ok: true, content: 'PREFIX', binary: false, truncated: true, sizeBytes: 9_000_000, mtimeMs: 2 });
    await flush(() => ref.current!.startEdit());
    await waitFor(() => expect(ref.current!.editing).toBe(false));
    expect(onDiskRead).toHaveBeenCalled();
  });
});

describe('earlier versions', () => {
  const offered = (over: Record<string, unknown> = {}) => {
    const onEditStateChange = vi.fn();
    mountDirect({ onEditStateChange, ...over }).utils.unmount();
    return onEditStateChange.mock.calls.at(-1)![0].versions;
  };

  it('are offered for a text file, not for a picture or an unreadable binary, and never on a paired screen', () => {
    (window as any).claude.capabilities = { projectWrites: true };
    expect(offered()).toBe(true);
    expect(offered({ artifact: record(uid(), 'photo.png'), content: null })).toBe(false);
    expect(offered({ artifact: record(uid(), 'blob.dat'), content: null, contentInfo: { binary: true } })).toBe(false);
    setConnectionMode('remote'); // may otherwise change files
    try { expect(offered()).toBe(false); } finally { setConnectionMode('local'); }
  });
});

describe('saving', () => {
  beforeEach(() => { bridge.auto = () => ({ ok: true, content: 'hello', orphan: false, mtimeMs: 42 }); });

  it('sends the version stamp read when editing began, keeps a recovery copy while typing, and drops it once saved', async () => {
    const { ref, utils, id } = mountDirect();
    await flush(() => ref.current!.startEdit());
    await waitFor(() => expect(bridge.get).toHaveBeenCalled());
    type(utils, 'unsaved live edit');
    expect(ref.current!.dirty).toBe(true);
    flushRecoveryDrafts();
    expect(readRecoveryDraft(`file:/proj|${id}`)).toMatchObject({ text: 'unsaved live edit', mtimeMs: 42 });
    await flush(() => ref.current!.saveEdit());
    expect(bridge.save).toHaveBeenCalledTimes(1);
    expect(bridge.save.mock.calls[0][4]).toBe('unsaved live edit');
    expect(bridge.save.mock.calls[0][6]).toMatchObject({ baseMtimeMs: 42 });
    flushRecoveryDrafts();
    expect(readRecoveryDraft(`file:/proj|${id}`)).toBeNull();
  });

  it('a file left mid-edit comes back mid-edit with its stamp, but one saved before leaving does not', async () => {
    const id = uid();
    const first = mountDirect({ artifact: record(id) });
    await flush(() => first.ref.current!.startEdit());
    await waitFor(() => expect(bridge.get).toHaveBeenCalled());
    type(first.utils, 'edited but not saved');
    first.utils.unmount(); // no guard ran: the games panel, a layout switch, a pill click...

    const second = mountDirect({ artifact: record(id) });
    await waitFor(() => expect(second.ref.current!.editing).toBe(true));
    expect(textarea(second.utils).value).toBe('edited but not saved');
    // Back in an editor, the draft is no longer ALSO parked: exactly one unsaved mark, not two (a quit prompt would list it twice).
    expect(unsavedEditsNow()).toHaveLength(1);
    await flush(() => second.ref.current!.saveEdit());
    expect(bridge.save.mock.calls[0][6]).toMatchObject({ baseMtimeMs: 42 });
    second.utils.unmount();

    const third = mountDirect({ artifact: record(id) });
    await flush(() => {});
    expect(third.ref.current!.editing).toBe(false);
  });

  it('says a recovered draft is older than the file, and does not save over it unasked', async () => {
    bridge.auto = () => ({ ok: true, content: 'hello', orphan: false, mtimeMs: 1 });
    const artifact = record('stale-edit');
    const first = mountDirect({ artifact });
    await flush(() => first.ref.current!.startEdit());
    type(first.utils, 'my old draft');
    first.utils.unmount();
    bridge.auto = () => ({ ok: true, content: 'changed since', orphan: false, mtimeMs: 2 });
    const second = mountDirect({ artifact, content: 'changed since' });
    await waitFor(() => expect(second.ref.current!.editing).toBe(true));
    expect(second.utils.getByText(CONFLICT)).toBeTruthy();
    await flush(async () => { expect(await second.ref.current!.saveEdit()).toBe(false); });
    expect(bridge.save).not.toHaveBeenCalled();
  });

  it('a stale draft parked after the file was only touched still cannot be saved unasked', async () => {
    bridge.auto = () => ({ ok: true, content: 'hello', orphan: false, mtimeMs: 1 });
    const artifact = record('stale-touched');
    const first = mountDirect({ artifact });
    await flush(() => first.ref.current!.startEdit());
    type(first.utils, 'my old draft');
    first.utils.unmount();
    bridge.auto = () => ({ ok: true, content: 'changed since', orphan: false, mtimeMs: 77 });
    const second = mountDirect({ artifact, content: 'changed since' });
    await fileChanged(artifact.id);
    second.utils.unmount();
    expect(takeDraft('/proj|stale-touched')?.mtimeMs).toBeNull(); // the quit prompt's Save then asks first
  });

  it('keeps no draft of a link that ends at a password or key file', async () => {
    bridge.auto = () => ({ ok: true, content: 'hello', orphan: false, mtimeMs: 1 });
    const { ref, utils } = mountDirect({ artifact: record('linked-key'), contentInfo: { secret: true } });
    await flush(() => ref.current!.startEdit());
    type(utils, 'SECRET=1');
    flushRecoveryDrafts();
    expect(readRecoveryDraft('file:/proj|linked-key')).toBeNull();
  });

  it('a draft journaled by a crashed window is offered back with its original stamp, and restoring does not clear it', async () => {
    const id = uid();
    writeRecoveryDraft(`file:/proj|${id}`, { text: 'recovered edit', mtimeMs: 7, name: 'notes.md' });
    flushRecoveryDrafts();
    const { ref, utils } = mountDirect({ artifact: record(id) });
    await waitFor(() => expect(ref.current!.editing).toBe(true));
    expect(textarea(utils).value).toBe('recovered edit');
    expect(readRecoveryDraft(`file:/proj|${id}`)).toMatchObject({ text: 'recovered edit', mtimeMs: 7 });
    await flush(() => ref.current!.saveEdit());
    expect(bridge.save.mock.calls[0][6]).toMatchObject({ baseMtimeMs: 7 });
  });

  it('a save that rejects shows the real reason and keeps the editor open', async () => {
    bridge.save.mockRejectedValue(new Error('EACCES: permission denied'));
    const { ref, utils } = mountDirect();
    await flush(() => ref.current!.startEdit());
    let ok: boolean | undefined;
    await flush(async () => { ok = await ref.current!.saveEdit(); });
    expect(ok).toBe(false);
    expect(utils.getByText(/permission denied/i)).toBeTruthy();
    expect(utils.container.textContent).toMatch(/save/i); // says the SAVE failed, not that a read did
    expect(ref.current!.editing).toBe(true);
  });

  it('a save refused for a file outside the project folders says so in words, not as a bare code', async () => {
    bridge.save.mockResolvedValue({ ok: false, error: 'outside-projects' });
    const { ref, utils } = mountDirect();
    await flush(() => ref.current!.startEdit());
    await flush(() => ref.current!.saveEdit());
    expect(utils.container.textContent).toMatch(/outside/i);
    expect(utils.container.textContent).not.toContain('outside-projects');
  });

  it('a conflicting save raises the changed-on-disk notice; plain Save is then refused, and the diff has no second scroller', async () => {
    bridge.save.mockResolvedValue({ ok: false, error: 'conflict' });
    const longDraft = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    bridge.auto = () => ({ ok: true, content: 'disk version', orphan: false, mtimeMs: 99 });
    const { ref, utils } = mountDirect({ content: longDraft });
    await flush(() => ref.current!.startEdit());
    let ok: boolean | undefined;
    await flush(async () => { ok = await ref.current!.saveEdit(); });
    expect(ok).toBe(false);
    expect(utils.getByText(CONFLICT)).toBeTruthy();

    await flush(async () => { ok = await ref.current!.saveEdit(); });
    expect(ok).toBe(false);
    expect(bridge.save).toHaveBeenCalledTimes(1); // the deliberate "Keep mine" is the only way past a known conflict

    // The diff starts closed: the button offers to open it (and flips to hiding it once open).
    await flush(() => fireEvent.click(utils.getByRole('button', { name: /view changes/i })));
    expect(utils.queryByText(/more lines/i)).toBeNull(); // the banner's box is the only scroller

    bridge.save.mockResolvedValue({ ok: true, mtimeMs: 101 });
    await flush(() => fireEvent.click(utils.getByRole('button', { name: /keep mine/i })));
    expect(bridge.save).toHaveBeenCalledTimes(2);
    expect(bridge.save.mock.calls[1][6]).not.toHaveProperty('baseMtimeMs'); // force: no stamp
    expect(utils.queryByText(CONFLICT)).toBeNull();
  });

  // WHY: a failed re-read after a conflict used to reject the save call itself (the Keep-mine path never catches it);
  // it must come back as a plain "not saved" with a visible reason, and no half-built conflict banner.
  it('a conflicting save whose re-read of the file fails is refused with a message, not thrown', async () => {
    bridge.save.mockResolvedValue({ ok: false, error: 'conflict' });
    const { ref, utils } = mountDirect();
    await flush(() => ref.current!.startEdit());
    bridge.get.mockReset().mockRejectedValue(new Error('bridge dropped'));
    let ok: boolean | undefined;
    await flush(async () => { ok = await ref.current!.saveEdit(); });
    expect(ok).toBe(false);
    expect(utils.getByText(/re-read/i)).toBeTruthy();
    expect(utils.queryByRole('button', { name: /keep mine/i })).toBeNull();
  });

  it('typing never re-subscribes the on-disk watcher, and a change that lands afterwards is compared with the LATEST draft', async () => {
    const { ref, utils, id } = mountDirect();
    await flush(() => ref.current!.startEdit());
    await waitFor(() => expect(ref.current!.editing).toBe(true));
    const before = bridge.subscribes;
    for (const value of ['h', 'he', 'hel', 'hell', 'hello!']) await flush(() => type(utils, value));
    expect(bridge.subscribes).toBe(before);

    bridge.auto = () => ({ ok: true, content: 'hello!', orphan: false, mtimeMs: 50 });
    const reads = bridge.get.mock.calls.length;
    await fileChanged(id);
    await waitFor(() => expect(bridge.get.mock.calls.length).toBeGreaterThan(reads));
    // settle: the reply to that read has been delivered; disk equals the draft, so nothing is raised
    await flush(() => {});
    expect(utils.queryByText(CONFLICT)).toBeNull();

    bridge.auto = () => ({ ok: true, content: 'someone else', orphan: false, mtimeMs: 60 });
    await fileChanged(id);
    await waitFor(() => expect(utils.getByText(CONFLICT)).toBeTruthy());
  });

  it('raises no conflict when the file on disk is still the one being edited, and takes its new token', async () => {
    const { ref, utils, id } = mountDirect();
    await flush(() => ref.current!.startEdit());
    type(utils, 'hello, typing');
    bridge.auto = () => ({ ok: true, content: 'hello', orphan: false, mtimeMs: 77 });
    await fileChanged(id);
    expect(utils.queryByText(CONFLICT)).toBeNull();
    await flush(() => ref.current!.saveEdit());
    expect(bridge.save.mock.calls[0][6]).toEqual({ baseMtimeMs: 77 });
  });

  it('a change notice for our own save cannot put the old text back', async () => {
    const onDiskRead = vi.fn();
    let answerSave!: (v: unknown) => void;
    bridge.save.mockImplementation(() => new Promise((r) => { answerSave = r; }));
    const { ref, utils, id } = mountDirect({ onDiskRead });
    await flush(() => ref.current!.startEdit());
    type(utils, 'hello and more');
    let saving!: Promise<boolean>;
    await act(async () => { saving = ref.current!.saveEdit(); });
    bridge.auto = null; // this read stays parked until the save has answered
    await fileChanged(id);
    await flush(async () => {
      answerSave({ ok: true, mtimeMs: 100 });
      await saving;
      bridge.pending.at(-1)!.resolve({ ok: true, content: 'hello and more', orphan: false, mtimeMs: 100 });
    });
    expect(onDiskRead.mock.calls.at(-1)![0].content).toBe('hello and more');
  });

  it('keeps a Windows file’s line endings, and undoing the typing is not an unsaved change', async () => {
    bridge.auto = () => ({ ok: true, content: 'a\r\nb\r\n', orphan: false, mtimeMs: 42 });
    const { ref, utils } = mountDirect({ content: 'a\r\nb\r\n' });
    await flush(() => ref.current!.startEdit());
    await flush(() => { type(utils, 'a\nB\n'); });
    await flush(() => { type(utils, 'a\nb\n'); });
    expect(ref.current!.dirty).toBe(false);
    await flush(() => { type(utils, 'a\nB\nc\n'); });
    expect(ref.current!.dirty).toBe(true);
    await flush(() => ref.current!.saveEdit());
    expect(bridge.save.mock.calls[0][4]).toBe('a\r\nB\r\nc\r\n');
  });

  it('writes a file with mixed endings back untouched when nothing changed, and LF files stay LF', () => {
    expect(withLineEndings('a\nb\nc\n', 'a\r\nb\nc\r\n')).toBe('a\r\nb\nc\r\n');
    expect(withLineEndings('x\ny\n', 'a\nb\n')).toBe('x\ny\n');
    expect(withLineEndings('x\ny\n', 'a\r\nb\nc\n')).toBe('x\ny\n');
  });

  // The stamp normally comes from startEdit's read; when that read failed, a save must check first.
  it.each([
    ['the file is unchanged', { content: 'hello', mtimeMs: 77 }, 'saved with the fresh stamp'],
    ['the file changed meanwhile', { content: 'someone else wrote this', mtimeMs: 88 }, 'conflict'],
    ['the check itself fails', null, 'refused'],
  ])('with no stamp and %s', async (_name, disk, outcome) => {
    bridge.auto = null;
    bridge.get.mockRejectedValueOnce(new Error('bridge closed'));
    if (disk) bridge.auto = () => ({ ok: true, orphan: false, ...disk });
    else bridge.get.mockRejectedValue(new Error('bridge closed'));
    const { ref, utils } = mountDirect();
    await flush(() => ref.current!.startEdit());
    expect(ref.current!.editing).toBe(true);
    let ok: boolean | undefined;
    await flush(async () => { ok = await ref.current!.saveEdit(); });
    if (outcome === 'saved with the fresh stamp') {
      expect(bridge.save).toHaveBeenCalledTimes(1);
      expect(bridge.save.mock.calls[0][6]).toMatchObject({ baseMtimeMs: 77 });
      return;
    }
    expect(ok).toBe(false);
    expect(bridge.save).not.toHaveBeenCalled();
    if (outcome === 'conflict') expect(utils.getByText(CONFLICT)).toBeTruthy();
    else expect(utils.getByText(/check/i)).toBeTruthy();
  });
});

describe('reads that arrive late', () => {
  const READY = { ok: true, content: 'original', mtimeMs: 42, sizeBytes: 8 };

  // Put the editor in a dirty state with an external change waiting to be delivered.
  async function editAndTypeIn(view: ReturnType<typeof render>, ref: React.RefObject<ActiveArtifactHandle | null>, id: string, text: string) {
    await flush(() => ref.current!.startEdit());
    await answerLast({ ok: true, content: 'original', mtimeMs: 42 });
    type(view, text);
  }

  it.each([['before the event', false, false], ['while it is pending', true, false], ['while it is pending, file now huge', true, true]])(
    'typing %s is never overwritten by the external write, which becomes a conflict with the original stamp kept', async (_when, typeAfter, huge) => {
      const ref = React.createRef<ActiveArtifactHandle>();
      const snapshot = vi.fn();
      const a = record(uid());
      const view = render(<Host artifact={a} viewerRef={ref} onSnapshot={snapshot} />);
      await answer(0, { ok: true, content: 'original', sizeBytes: 8 });
      await editAndTypeIn(view, ref, a.id, typeAfter ? 'original' : 'my unsaved typing');
      await fileChanged(a.id);
      if (typeAfter) type(view, 'my unsaved typing');
      const sizeBytes = huge ? 9_000_000 : 13;
      await answerLast({ ok: true, content: 'external edit', sizeBytes, truncated: huge, mtimeMs: 99 });
      expect(textarea(view).value).toBe('my unsaved typing');
      expect(view.getByRole('button', { name: /use the saved file/i })).toBeTruthy();
      expect(snapshot.mock.calls.at(-1)![0]).toMatchObject({ content: 'original', contentInfo: { sizeBytes, truncated: huge } });
      let ok: boolean | undefined;
      await flush(async () => { ok = await ref.current!.saveEdit(); });
      expect(ok).toBe(false);
      expect(bridge.save).not.toHaveBeenCalled();
      view.unmount();
      flushRecoveryDrafts();
      expect(readRecoveryDraft(`file:/proj|${a.id}`)).toMatchObject({ text: 'my unsaved typing', mtimeMs: 42 });
    });

  // Start a read of one kind; returns once it is parked and its pending slot is the last one.
  async function startRead(source: string, view: ReturnType<typeof render>, ref: React.RefObject<ActiveArtifactHandle | null>, id: string) {
    if (source === 'watcher') await fileChanged(id);
    else if (source === 'edit') await flush(() => ref.current!.startEdit());
    else if (source === 'full') fireEvent.click(view.getByRole('button', { name: /whole file/i }));
    else {
      await editAndTypeIn(view, ref, id, 'my edit');
      await fileChanged(id);
      await answerLast({ ok: true, content: 'external edit', mtimeMs: 99 });
      fireEvent.click(view.getByRole('button', { name: /use the saved file/i }));
    }
  }

  it.each(['watcher', 'edit', 'full', 'disk'].flatMap((s) => ['id', 'root', 'path', 'return', 'retry', 'unmount'].map((c) => [s, c])))(
    'a late %s answer is ignored after the selection changes by %s', async (source, change) => {
      const ref = React.createRef<ActiveArtifactHandle>();
      const snapshot = vi.fn();
      const delivery = vi.fn();
      const a = record(uid(), 'a.md');
      const props = { artifact: a, viewerRef: ref, onSnapshot: snapshot, onDelivery: delivery };
      const view = render(<Host {...props} />);
      const ready = { ...READY, truncated: source === 'full', sizeBytes: source === 'full' ? 9_000_000 : 8 };
      await answer(0, ready);
      await startRead(source, view, ref, a.id);
      const stale = bridge.pending.at(-1)!;

      if (change === 'retry') await flush(() => snapshot.mock.calls.at(-1)![0].retryRead());
      else if (change === 'unmount') view.unmount();
      else {
        const other = change === 'id' || change === 'return' ? { ...a, id: `${a.id}-b` } : change === 'path' ? { ...a, path: 'b.md' } : a;
        view.rerender(<Host {...props} artifact={other} root={change === 'root' ? '/other' : '/proj'} />);
        if (change === 'return') view.rerender(<Host {...props} />);
      }
      if (change !== 'unmount') await answerLast({ ...ready, content: 'current' });
      const deliveries = delivery.mock.calls.length;
      const commits = snapshot.mock.calls.length;
      await flush(() => stale.resolve({ ok: true, content: 'STALE ACTION', truncated: true, resolvedPath: '/old/path' }));
      expect(delivery).toHaveBeenCalledTimes(deliveries);
      expect(snapshot).toHaveBeenCalledTimes(commits);
      if (change !== 'unmount') expect(snapshot.mock.calls.at(-1)![0]).toMatchObject({ content: 'current' });
    });

  it.each(['full', 'disk'])('a current %s read is applied: text and its size/partial facts arrive together', async (source) => {
    const ref = React.createRef<ActiveArtifactHandle>();
    const snapshot = vi.fn();
    const a = record(uid());
    const view = render(<Host artifact={a} viewerRef={ref} onSnapshot={snapshot} />);
    await answer(0, { ...READY, truncated: source === 'full', sizeBytes: source === 'full' ? 9_000_000 : 8 });
    await startRead(source, view, ref, a.id);
    await answerLast({ ok: true, content: 'explicit disk', truncated: false, sizeBytes: 13, resolvedPath: '/real/place.md' });
    expect(snapshot.mock.calls.at(-1)![0]).toMatchObject({ content: 'explicit disk', contentInfo: { truncated: false, sizeBytes: 13, resolvedPath: '/real/place.md' } });
  });

  it.each(['id', 'root', 'path', 'return', 'retry', 'unmount'])('a delivery handle captured before a %s change is dead', async (change) => {
    const initial = { root: '/proj', id: uid(), path: 'a.md' };
    const hook = renderHook(({ root, id, path }) => useArtifactContent(root, id, path), { initialProps: initial });
    await answer(0, { ok: true, content: 'initial' });
    const stale = hook.result.current.applyDiskRead;
    if (change === 'retry') await flush(hook.result.current.retryRead);
    else if (change === 'unmount') hook.unmount();
    else {
      hook.rerender({ ...initial, ...(change === 'root' ? { root: '/other' } : change === 'path' ? { path: 'b.md' } : { id: 'other' }) });
      if (change === 'return') hook.rerender(initial);
    }
    if (change !== 'unmount') await answerLast({ ok: true, content: 'current' });
    await flush(() => stale({ ok: true, content: 'STALE RAW', resolvedPath: '/old', truncated: true }));
    if (change === 'unmount') return;
    expect(hook.result.current.content).toBe('current');
    await flush(() => hook.result.current.applyDiskRead({ ok: true, content: 'explicit current', sizeBytes: 16 }));
    expect(hook.result.current.content).toBe('explicit current');
  });

  it('the read hook never paints the previous file: a switch or retry commits only blank loading, and a missing file is never shown for the next picture', async () => {
    const commits: Array<{ content: string | null; info: unknown; phase: string }> = [];
    function Probe({ root, id, path }: { root: string; id: string; path: string }) {
      const r = useArtifactContent(root, id, path);
      React.useLayoutEffect(() => { commits.push({ content: r.content, info: r.contentInfo, phase: r.contentState.phase }); });
      (Probe as any).retry = r.retryRead;
      return null;
    }
    const blank = () => commits.length > 0 && commits.every((c) => c.content === null && c.info === null && c.phase === 'loading');
    const base = { root: '/proj', id: 'a1', path: 'a.md' };
    const view = render(<Probe {...base} />);
    await answer(0, { ok: true, content: 'previous file', sizeBytes: 13, resolvedPath: '/proj/a.md' });
    for (const [field, value] of [['id', 'a2'], ['root', '/other'], ['path', 'b.md']] as const) {
      commits.length = 0;
      view.rerender(<Probe {...base} {...{ [field]: value }} />);
      expect(blank()).toBe(true);
      view.rerender(<Probe {...base} />);
      await answerLast({ ok: true, content: 'previous file' });
    }
    view.rerender(<Probe {...base} id="err" />);
    await answerLast({ ok: false, error: 'read-failed' });
    expect(commits.at(-1)!.phase).toBe('error');
    commits.length = 0;
    await flush((Probe as any).retry);
    expect(blank()).toBe(true);

    const gone = render(<Probe root="/proj" id="missing" path="missing.md" />);
    await answerLast({ ok: true, orphan: true, content: null });
    expect(commits.at(-1)!.phase).toBe('missing');
    commits.length = 0;
    gone.rerender(<Probe root="/proj" id="image" path="wealth-game.jpg" />);
    expect(commits.map((c) => c.phase)).not.toContain('missing');
    expect(commits.at(-1)!.phase).toBe('ready');
  });
});

describe('a draft survives switching away', () => {
  async function draftOn(view: ReturnType<typeof render>, ref: React.RefObject<ActiveArtifactHandle | null>) {
    await answer(0, { ok: true, content: 'A original' });
    await flush(() => ref.current!.startEdit());
    await answer(1, { ok: true, content: 'A original', mtimeMs: 42 });
    type(view, 'A unsaved');
    expect(ref.current!.dirty).toBe(true);
  }

  it.each(['id', 'root', 'path'])('an unguarded switch of the %s parks the draft; coming back restores it (a rename keeps it in place)', async (field) => {
    const ref = React.createRef<ActiveArtifactHandle>();
    const a = record(uid(), 'draft.md');
    const b = field === 'id' ? { ...a, id: `${a.id}-b`, path: 'b.md' } : field === 'path' ? { ...a, path: 'renamed.md' } : a;
    const view = render(<Host artifact={a} viewerRef={ref} />);
    await draftOn(view, ref);
    view.rerender(<Host artifact={b} root={field === 'root' ? '/other' : '/proj'} viewerRef={ref} />);
    await answer(2, { ok: true, content: field === 'path' ? 'A original' : 'B original' });
    if (field === 'path') expect(textarea(view).value).toBe('A unsaved');
    else { expect(ref.current!.editing).toBe(false); expect(textarea(view)).toBeNull(); }
    view.rerender(<Host artifact={a} viewerRef={ref} />);
    await answer(3, { ok: true, content: 'A original' });
    expect(ref.current!.editing).toBe(true);
    expect(textarea(view).value).toBe('A unsaved');
    await flush(() => { void ref.current!.saveEdit(); });
    expect(bridge.save.mock.calls.at(-1)![6]).toMatchObject({ baseMtimeMs: 42 });
  });

  it.each(['rejected', 'error', 'missing', 'binary', 'truncated'])('a renamed file whose read %s keeps the draft recoverable', async (failure) => {
    const ref = React.createRef<ActiveArtifactHandle>();
    const snapshot = vi.fn();
    const a = record(uid(), 'original.md');
    const renamed = { ...a, path: 'renamed.md' };
    const view = render(<Host artifact={a} viewerRef={ref} onSnapshot={snapshot} />);
    await draftOn(view, ref);
    view.rerender(<Host artifact={renamed} viewerRef={ref} onSnapshot={snapshot} />);
    expect(ref.current!.editing).toBe(false);
    expect(snapshot.mock.calls.at(-1)![0]).toMatchObject({ content: null, contentInfo: null });
    await flush(() => {
      if (failure === 'rejected') bridge.pending[2].reject(new Error('read denied'));
      else bridge.pending[2].resolve(failure === 'error' ? { ok: false, error: 'read denied' }
        : failure === 'missing' ? { ok: true, orphan: true, content: null }
        : failure === 'binary' ? { ok: true, binary: true, content: null }
        : { ok: true, content: 'prefix', truncated: true, sizeBytes: 9_000_000 });
    });
    expect(ref.current!.editing).toBe(false);
    expect(view.queryByText(GONE) !== null).toBe(failure === 'missing'); // only a real not-found claims deletion
    if (['rejected', 'error', 'missing'].includes(failure)) await flush(() => snapshot.mock.calls.at(-1)![0].retryRead());
    else { view.unmount(); render(<Host artifact={renamed} viewerRef={ref} onSnapshot={snapshot} />); }
    await answerLast({ ok: true, content: 'A original' });
    expect(ref.current!.editing).toBe(true);
    expect(document.querySelector('textarea')!.value).toBe('A unsaved');
    await flush(() => ref.current!.saveEdit());
    expect(bridge.save.mock.calls.at(-1)![3]).toBe(a.id);
    expect(bridge.save.mock.calls.at(-1)![4]).toBe('A unsaved');
    expect(bridge.save.mock.calls.at(-1)![6]).toMatchObject({ baseMtimeMs: 42 });
  });
});

describe('comments next to the file', () => {
  afterEach(() => { commentLayout.narrow = false; commentLayout.expanded = undefined; commentLayout.dispatch = undefined; __resetDocCommentsStoreForTest(); });

  it('shrinking the pane returns to reading without re-expanding, and Comments can open it again', async () => {
    commentLayout.narrow = true; commentLayout.expanded = false; commentLayout.dispatch = vi.fn();
    const ref = React.createRef<ActiveArtifactHandle>();
    const onCommentsStateChange = vi.fn();
    const props = { artifact: record('md-collapse'), content: 'A document to discuss.', projectRoot: '/proj', projectId: 'p1',
      projectName: 'Proj', sessionId: 's1', onContentChange: vi.fn(), onCommentsStateChange };
    const { rerender } = render(<ActiveArtifactView ref={ref} {...props} />);
    await waitFor(() => expect(ref.current).toBeTruthy());
    act(() => { ref.current!.toggleComments(); });
    expect(commentLayout.dispatch).toHaveBeenCalledTimes(1);
    commentLayout.expanded = true; commentLayout.narrow = false;
    rerender(<ActiveArtifactView ref={ref} {...props} />);
    commentLayout.expanded = false; commentLayout.narrow = true;
    rerender(<ActiveArtifactView ref={ref} {...props} />);
    expect(onCommentsStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ active: false, paneVisible: false }));
    expect(commentLayout.dispatch).toHaveBeenCalledTimes(1);
    act(() => { ref.current!.toggleComments(); });
    expect(commentLayout.dispatch).toHaveBeenCalledTimes(2);
  });

  describe('sending the comments from a full-width viewer', () => {
    const open = async (narrow: boolean, expanded: boolean) => {
      Object.assign(commentLayout, { narrow, expanded, dispatch: vi.fn() });
      const ref = React.createRef<ActiveArtifactHandle>();
      const props = { artifact: record(uid()), content: 'A document to discuss.', projectRoot: '/proj', projectId: 'p1',
        projectName: 'Proj', sessionId: 's1', onContentChange: vi.fn() };
      const view = render(<ActiveArtifactView ref={ref} {...props} />);
      await waitFor(() => expect(ref.current).toBeTruthy());
      act(() => { ref.current!.toggleComments(); });
      return { ref, again: () => view.rerender(<ActiveArtifactView ref={ref} {...props} />) };
    };

    it('shrinks a viewer the person had expanded, so the chat is in view', async () => {
      const { ref } = await open(false, true);
      act(() => { ref.current!.showChat(); });
      expect(commentLayout.dispatch!.mock.calls).toEqual([[{ type: 'DRAWER_EXPAND_TOGGLED' }]]);
    });

    it('shrinks once when Comments did the expanding', async () => {
      const { ref, again } = await open(true, false);
      commentLayout.expanded = true;
      again();
      act(() => { ref.current!.showChat(); });
      commentLayout.expanded = false;
      again();
      expect(commentLayout.dispatch).toHaveBeenCalledTimes(2);
    });
  });

  describe('on a code file', () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    const realRects = Element.prototype.getClientRects;
    beforeAll(() => {
      // jsdom has no layout: the popover needs a visible editor and CodeMirror needs coordinates to answer.
      Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
      spies.push(vi.spyOn(EditorView.prototype, 'coordsAtPos').mockReturnValue({ left: 10, right: 10, top: 20, bottom: 30 } as any));
    });
    afterAll(() => { Element.prototype.getClientRects = realRects; spies.forEach((s) => s.mockRestore()); });

    it('a fresh comment draft opens the small floating box over the selection, never the whole panel', async () => {
      bridge.auto = () => ({ ok: true, content: 'result += price\n', orphan: false, mtimeMs: 1 });
      addComment('total.py', 'result += p', 'line 3 · total.py', { startLine: 3, endLine: 3, prefix: '', suffix: '', occurrence: 0, projectRoot: '/proj' });
      const onCommentsStateChange = vi.fn();
      const { container } = render(<ActiveArtifactView artifact={record('py1', 'total.py')} content="result += price\n" projectRoot="/proj"
        projectId="p1" projectName="Proj" sessionId="s1" onContentChange={vi.fn()} onCommentsStateChange={onCommentsStateChange} />);
      await waitFor(() => expect(within(document.body).getByRole('textbox', { name: /new comment/i })).toBeTruthy());
      expect(onCommentsStateChange).not.toHaveBeenCalledWith(expect.objectContaining({ active: true }));
      expect(container.querySelector('[data-comments-list]')).toBeNull();
    });
  });
});

describe('after "Load the whole file"', () => {
  it('a change on disk re-reads all of it, not the first part', async () => {
    const { utils, id } = mountDirect({ content: 'PREFIX', contentInfo: { sizeBytes: 9_000_000, truncated: true }, onDiskRead: vi.fn() });
    bridge.auto = () => ({ ok: true, content: 'WHOLE', binary: false, truncated: false, sizeBytes: 9_000_000, mtimeMs: 3 });
    await flush(() => { fireEvent.click(utils.getByRole('button', { name: /whole file/i })); });
    bridge.get.mockClear();
    await fileChanged(id, 'modify');
    expect(bridge.get).toHaveBeenCalledWith('/proj', id, { full: true });
  });
});

describe('a file removed outside the app', () => {
  // The viewer waits a moment before believing a removal (a save can be a remove followed by an add).
  const open = async () => {
    const ref = React.createRef<ActiveArtifactHandle>();
    const id = uid();
    const view = render(<Host artifact={record(id)} viewerRef={ref} />);
    await answer(0, { ok: true, content: 'old words', sizeBytes: 9, mtimeMs: 1 });
    return { view, ref, id };
  };

  it('says it is no longer on disk', async () => {
    const { view, id } = await open();
    bridge.auto = () => ({ ok: true, orphan: true });
    await fileChanged(id, 'remove');
    await waitFor(() => expect(view.getByText(GONE)).toBeTruthy());
    expect(view.queryByText('old words')).toBeNull();
  });

  it('keeps unsaved typing on screen', async () => {
    const { view, ref, id } = await open();
    await flush(() => ref.current!.startEdit());
    await answerLast({ ok: true, content: 'old words', mtimeMs: 1 });
    type(view, 'my draft');
    bridge.auto = () => ({ ok: true, orphan: true });
    const reads = bridge.get.mock.calls.length;
    await fileChanged(id, 'remove');
    await waitFor(() => expect(bridge.get.mock.calls.length).toBeGreaterThan(reads));
    await flush(() => {});
    expect(textarea(view).value).toBe('my draft');
  });
});
