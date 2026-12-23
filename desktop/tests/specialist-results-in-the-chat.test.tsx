// @vitest-environment jsdom
// What a person sees when the assistant asks to hire a helper: the approval card says where the
// helper came from and what it may touch, and offers "Always allow" only when that promise can be
// kept. Rendered through the real ToolCard, the real per-folder helper lookup and the real
// consent card; only the backend's helper list is faked.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, renderHook, act } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { SpecialistEnvelope } from '../src/renderer/components/SpecialistEnvelope';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { useSpecialistDefinition, refreshSpecialistRoster } from '../src/renderer/hooks/useSpecialists';
import type { ToolCallState, SpecialistsListResult, SpecialistDefinitionView } from '../src/shared/types';

afterEach(cleanup);

const view = (v: Partial<SpecialistDefinitionView> & Pick<SpecialistDefinitionView, 'id' | 'charter' | 'source' | 'grantScope'>): SpecialistDefinitionView =>
  ({ displayName: v.id, description: '', allowedTools: ['Read'], warnings: [], offered: true, ...v });

const roster: SpecialistsListResult = {
  definitions: [
    view({ id: 'explorer', displayName: 'Explorer', charter: 'read-only', source: 'builtin', grantScope: 'builtin' }),
    view({ id: 'docs-writer', displayName: 'Docs Writer', charter: 'read-write', allowedTools: ['Write'], source: 'personal', grantScope: 'user', path: '/home/d/.youcoded/specialists/docs-writer.md' }),
    view({ id: 'repo-reviewer', displayName: 'Repo Reviewer', charter: 'read-only', source: 'claude-code', grantScope: 'project', path: '/work/proj/.claude/agents/repo-reviewer.md' }),
  ],
  skipped: [], folders: { personal: '/p', claudeUser: '/c' },
};

/** Fakes window.claude.specialists.list; returns the spy so a test can count calls. */
function fakeBackend(result: SpecialistsListResult) {
  const list = vi.fn().mockResolvedValue(result);
  (window as any).claude = {
    specialists: { list, getDelegatedModels: vi.fn().mockResolvedValue({ budget: null, frontier: null }), setDelegatedModel: vi.fn(), steer: vi.fn(), interrupt: vi.fn() },
    session: { respondToPermission: vi.fn().mockResolvedValue(true) },
  };
  return list;
}
const hireCard = (input: Record<string, unknown>, id: string): ToolCallState =>
  ({ toolUseId: 'tc-1', toolName: 'Task', input: { description: 'x', prompt: 'y', ...input }, status: 'awaiting-approval', requestId: `native-${id}` } as ToolCallState);
function renderCard(tool: ToolCallState, cwd: string) {
  return render(
    <ArtifactProvider value={{ state: { ...initialArtifactState, sessionCwd: { s1: cwd } }, dispatch: () => {} }}>
      <ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>
    </ArtifactProvider>,
  );
}
const allowButton = () => screen.queryByRole('button', { name: /always allow/i });
/** The one explanatory paragraph under the buttons that says how wide "Always allow" reaches. */
const grantNote = () => [...document.querySelectorAll('p')].map((p) => p.textContent ?? '').join('|');

describe('approving a helper hire', () => {
  // The note names the folder the grant is pinned to, resolved the way the backend resolves work_dir
  // (against the chat's folder), never the raw last segment typed: "./" is not a folder called ".".
  it.each<[string, string, string | null, string, string[]]>([
    ['a built-in helper', 'explorer', '.', 'cwd-builtin', []],
    ['a helper from the user\'s own folder reaches every project', 'docs-writer', '.', '/work/proj', ['everywhere']],
    ['a project helper names the chat folder', 'repo-reviewer', '.', '/work/proj', ['proj']],
    ['"./" still means the chat folder', 'repo-reviewer', './', '/work/proj', ['proj']],
    ['a narrowed folder names that folder, trailing slash and all', 'repo-reviewer', '/other/place/', '/work/proj', ['place']],
    ['".." walks up from the chat folder', 'repo-reviewer', '..', '/work/proj', ['work']],
    ['a relative sibling resolves against the chat folder', 'repo-reviewer', '../other', '/work/proj', ['other']],
    ['a hire with no folder gets no button (no grant could be kept)', 'docs-writer', null, '/work/proj', ['no-button']],
  ])('%s', async (_name, agent, workDir, cwd, [expected]) => {
    fakeBackend(roster);
    renderCard(hireCard({ agent, ...(workDir === null ? {} : { work_dir: workDir }) }, `r-${agent}-${workDir}`), cwd);
    // Default-closed: nothing is offered before the helper is resolved (a fresh folder, so no warm cache hides it).
    if (cwd === 'cwd-builtin') expect(allowButton()).toBeNull();
    const name = roster.definitions.find((d) => d.id === agent)!.displayName;
    await waitFor(() => expect(screen.getByTestId('specialist-envelope').textContent).toContain(name));

    if (expected === 'no-button') { expect(allowButton()).toBeNull(); expect(grantNote()).toBe(''); return; }
    await waitFor(() => expect(allowButton()).not.toBeNull());
    const note = grantNote();
    const folders = ['proj', 'work', 'other', 'place'];
    if (!expected) return; // built-in: just the button
    if (expected === 'everywhere') {
      expect(note).not.toBe('');
      for (const f of folders) expect(note).not.toMatch(new RegExp(`\\b${f}\\b`)); // wide grant names no folder
    } else {
      expect(note).toMatch(new RegExp(`\\b${expected}\\b`));
      for (const f of folders.filter((x) => x !== expected)) expect(note).not.toMatch(new RegExp(`\\b${f}\\b`)); // never the wrong folder
    }
  });

  it('shows the project file a helper came from, and a helper that never resolves never gets a button', async () => {
    const list = fakeBackend({ ...roster, folders: { personal: '/p', claudeUser: '/c', project: '/proj/.claude/agents' } });
    renderCard(hireCard({ agent: 'repo-reviewer', work_dir: '.' }, 'r-file'), '/work/proj');
    const env = await waitFor(() => screen.getByTestId('specialist-envelope'));
    await waitFor(() => expect(env.textContent).toContain('.claude/agents/repo-reviewer.md'));
    cleanup();

    list.mockClear();
    renderCard(hireCard({ agent: 'totally-unknown-agent' }, 'r-unknown'), 'cwd-unknown');
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // the first look, plus one retry for the miss
    // settle: nothing resolves it, so no button may ever appear
    await new Promise((r) => setTimeout(r, 30));
    expect(allowButton()).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('a non-hire card never makes the backend read its own project\'s helper folders', async () => {
    const list = fakeBackend({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    renderCard({ toolUseId: 'tc-r', toolName: 'Read', input: { file_path: '/proj/foo.ts' }, status: 'complete' } as ToolCallState, 'cwd-non-hire');
    // It DOES warm the shared no-folder list (so this is not passing because nothing was called)...
    await waitFor(() => expect(list).toHaveBeenCalledWith({ cwd: undefined, ensurePersonalFolder: undefined }));
    // ...but never the folder of the chat it sits in.
    expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ cwd: 'cwd-non-hire' }));
  });
});

describe('looking up a helper that is not in the list', () => {
  it('re-reads the list once per folder and helper, and an unrelated refresh does not start a loop', async () => {
    const cwd = 'cwd-refetch-once';
    const list = fakeBackend({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    const { result } = renderHook(() => useSpecialistDefinition(cwd, 'mystery-agent'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // first load + the one retry the miss triggers
    expect(result.current).toBeUndefined();
    await act(async () => { await refreshSpecialistRoster(cwd); }); // e.g. Settings' Refresh: the roster changes, the miss remains
    expect(list).toHaveBeenCalledTimes(3);
    // settle: the same miss was already retried, so no 4th call
    await new Promise((r) => setTimeout(r, 30));
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe('what the approval card promises, by where the helper came from', () => {
  const hire = { description: 'x', agent: 'whoever', prompt: 'y', work_dir: '.' };
  const show = (definition?: SpecialistDefinitionView) => {
    fakeBackend({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    render(<SpecialistEnvelope input={hire} definition={definition} cwd="/work/proj" />);
    const root = screen.getByTestId('specialist-envelope');
    return { text: root.textContent ?? '', lead: root.firstElementChild!.textContent ?? '', blocks: root.children.length, warning: root.children.length > 3 ? root.children[2].textContent ?? '' : '' };
  };
  const RW = ['Read', 'Write', 'Edit', 'Bash'];

  // blocks: the card is lead + list + footer, plus one more block (the trust warning) only for a helper whose
  // instructions came from a file rather than from the app.
  it.each<[string, SpecialistDefinitionView | undefined, { has: string[]; not?: string[]; trust: false | 'project' | 'device'; deletes: boolean; commands: boolean }]>([
    ['built-in, read-only', view({ id: 'explorer', displayName: 'Explorer', charter: 'read-only', allowedTools: ['Read', 'Glob', 'Grep', 'WebFetch'], source: 'builtin', grantScope: 'builtin' }),
      { has: ['Explorer', 'proj/', 'Read, Glob, Grep, WebFetch'], trust: false, deletes: false, commands: false }],
    ['built-in, read-write', view({ id: 'worker', displayName: 'Worker', charter: 'read-write', allowedTools: RW, source: 'builtin', grantScope: 'builtin' }),
      { has: ['Worker', 'proj/', RW.join(', ')], trust: false, deletes: true, commands: true }],
    ['a file in the project', view({ id: 'cr', displayName: 'cr', charter: 'read-write', allowedTools: RW, source: 'claude-code', grantScope: 'project', path: '/work/proj/.claude/agents/cr.md' }),
      { has: ['.claude/agents/cr.md', 'proj/'], not: ['~/.claude'], trust: 'project', deletes: true, commands: true }],
    ['a file in the personal folder, no shell', view({ id: 'dw', displayName: 'dw', charter: 'read-write', allowedTools: ['Read', 'Write', 'Edit'], source: 'personal', grantScope: 'user', path: '/home/d/.youcoded/specialists/dw.md' }),
      { has: ['dw.md', 'proj/', 'Read, Write, Edit'], not: ['.claude/agents'], trust: 'device', deletes: true, commands: false }],
    ['a file in ~/.claude/agents', view({ id: 'foo', displayName: 'foo', charter: 'read-only', source: 'claude-code', grantScope: 'user', path: '/home/d/.claude/agents/foo.md' }),
      { has: ['~/.claude/agents/foo.md', 'proj/'], not: ['/specialists'], trust: 'device', deletes: false, commands: false }],
    ['a helper that could not be looked up', undefined,
      { has: ['whoever'], trust: false, deletes: true, commands: false }],
  ])('%s', (_name, definition, want) => {
    const { text, lead, blocks } = show(definition);
    for (const h of want.has) expect(text).toContain(h);
    for (const h of want.not ?? []) expect(text).not.toContain(h); // the origin is named, and not mistaken for another
    expect(blocks).toBe(want.trust ? 4 : 3);
    expect(/delet/i.test(text)).toBe(want.deletes); // a helper that cannot write is not promised a deletion check
    expect(/commands/i.test(lead)).toBe(want.commands); // only a helper with a shell is said to run commands
    if (!definition) expect(text).not.toMatch(/Read|Write|Edit/); // no invented tool list for an unknown helper
  });

  it('warns differently about a project\'s own file than about a file on the device', () => {
    const warn = (def: SpecialistDefinitionView) => { const w = show(def).warning; cleanup(); return w; };
    const project = warn(view({ id: 'p', charter: 'read-only', source: 'claude-code', grantScope: 'project', path: '/work/proj/.claude/agents/p.md' }));
    const device = warn(view({ id: 'd', charter: 'read-only', source: 'personal', grantScope: 'user', path: '/home/d/.youcoded/specialists/d.md' }));
    expect(project).not.toBe(device);
    // One key word tells which is which: a repo's file comes from the project, a personal one does not.
    expect(project).toMatch(/project/i);
    expect(device).not.toMatch(/project/i);
  });
});

describe('a hire card in a chat whose assistant has tools switched off', () => {
  it('names only the tools the helper will really get, and promises no commands', () => {
    fakeBackend(roster);
    render(<SpecialistEnvelope
      input={{ agent: 'worker', prompt: 'y', work_dir: '.' }}
      definition={view({ id: 'worker', displayName: 'Worker', charter: 'read-write', allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'WebFetch'], source: 'builtin', grantScope: 'builtin' })}
      blockedTools={['Bash', 'BashOutput', 'KillShell', 'AskAgent', 'WebFetch', 'WebSearch']}
    />);
    const card = screen.getByTestId('specialist-envelope').textContent!;
    expect(card).toMatch(/Read, Write, Edit/);
    expect(card).toContain('Cannot run commands.');
    expect(card).not.toMatch(/Bash|WebFetch|and run commands/);
  });
});

describe('a hire with no model to run on', () => {
  const hire = (id: string, automaticModels: Record<string, string>) =>
    ({ ...hireCard({ agent: 'explorer', work_dir: '.' }, id), automaticModels } as ToolCallState);

  it('offers no Yes and no Always allow, only No and the way to choose a model', async () => {
    fakeBackend(roster);
    renderCard(hire('blocked', {}), 'cwd-blocked');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose specialist models' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(allowButton()).toBeNull();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
  });

  it('keeps Yes where the provider has its own model for it', async () => {
    fakeBackend(roster);
    renderCard(hire('fine', { budget: 'gpt-5.6-terra' }), 'cwd-fine');
    await waitFor(() => expect(allowButton()).not.toBeNull());
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
  });
});
