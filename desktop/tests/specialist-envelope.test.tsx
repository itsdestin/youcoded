// @vitest-environment jsdom
/**
* The renderer's per-cwd definition lookup (useSpecialistDefinition) and the Always-allow gate it feeds:
* a Task card passing its cwd resolves PROJECT-defined specialists; a miss refetches at most once per
* (cwd, agentId); Always-allow is default-CLOSED until the lookup answers.
*/
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, renderHook, act } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { hireWords, type HireInput } from '../src/renderer/components/ask-card/hire-words';
import { AskFrame } from '../src/renderer/components/ask-card/AskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { useSpecialistDefinition, refreshSpecialistRoster } from '../src/renderer/hooks/useSpecialists';
import type { ToolCallState, SpecialistsListResult, SpecialistDefinitionView } from '../src/shared/types';

afterEach(cleanup);

/** The hire card's words, framed as ToolAskCard frames them. */
function HireCard(props: HireInput) {
  const w = hireWords(props);
  return <div data-testid="specialist-envelope"><AskFrame icon={w.icon} title={w.title} why={w.why}>{w.thing}</AskFrame></div>;
}
const toolCard = () => document.querySelector('[data-tool-use-id="tc-1"]')!;

/** Stubs window.claude.specialists.list to resolve `result` every call, and
 *  returns the spy so a test can assert how many times it was invoked. */
function mockSpecialistsList(result: SpecialistsListResult): ReturnType<typeof vi.fn> {
  const list = vi.fn().mockResolvedValue(result);
  (window as any).claude = {
    specialists: {
      list,
      getDelegatedModels: vi.fn().mockResolvedValue({ budget: null, frontier: null }),
      setDelegatedModel: vi.fn(),
      steer: vi.fn(),
      interrupt: vi.fn(),
    },
    session: { respondToPermission: vi.fn().mockResolvedValue(true) },
  };
  return list;
}

function renderTaskCard(tool: ToolCallState, cwd: string) {
  return render(
    <ArtifactProvider value={{ state: { ...initialArtifactState, sessionCwd: { s1: cwd } }, dispatch: () => {} }}>
      <ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>
    </ArtifactProvider>,
  );
}

const taskCall = (over: Partial<ToolCallState> = {}): ToolCallState => ({
  toolUseId: 'tc-1',
  toolName: 'Task',
  input: { description: 'x', agent: 'docs-writer', prompt: 'y', work_dir: '.' },
  status: 'awaiting-approval',
  requestId: 'native-1',
  ...over,
} as ToolCallState);

describe('a project-defined helper resolves when the card passes its cwd', () => {
  it('shows the project file\'s definition and provenance, not just the built-ins', async () => {
    mockSpecialistsList({
      definitions: [{
        id: 'docs-writer', displayName: 'Docs Writer', description: 'Writes docs.',
        charter: 'read-write', allowedTools: ['Read', 'Write', 'Edit'],
        source: 'claude-code', grantScope: 'project', path: '/proj/.claude/agents/docs-writer.md',
        warnings: [], offered: true,
      }],
      skipped: [],
      folders: { personal: '/home/d/.youcoded/specialists', claudeUser: '/home/d/.claude/agents', project: '/proj/.claude/agents' },
    });

    renderTaskCard(taskCall({ input: { description: 'x', agent: 'docs-writer', prompt: 'y', work_dir: '.' } }), '/proj');

    await waitFor(() => expect(toolCard().textContent).toContain('Docs Writer'));
    // The file is named inside the sentence saying what approving grants.
    expect(toolCard().textContent).toContain('.claude/agents/docs-writer.md in this project');
  });
});

describe('the definition refetch-on-miss', () => {
  it('fires exactly once per (cwd, agentId) — a genuinely unknown id never loops', async () => {
    const cwd = 'cwd-refetch-once';
    const list = mockSpecialistsList({
      definitions: [],
      skipped: [],
      folders: { personal: '/p', claudeUser: '/c' },
    });

    const { result } = renderHook(() => useSpecialistDefinition(cwd, 'mystery-agent'));

    // Initial load (1) + the one retry the first miss triggers (2).
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(result.current).toBeUndefined();

    // Something UNRELATED refreshes the same cwd (Settings' Refresh button,
    // or another card's own miss on a different id) — the roster object
    // changes, but 'mystery-agent' is STILL missing from it.
    await act(async () => { await refreshSpecialistRoster(cwd); });
    expect(list).toHaveBeenCalledTimes(3);

    // settle (negative assertion): the same miss must not trigger a 4th call.
    await new Promise((r) => setTimeout(r, 30));
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe('Always-allow on a Task hire', () => {
  const roster: SpecialistsListResult = {
    definitions: [
      {
        id: 'explorer', displayName: 'Explorer', description: 'Finds things.',
        charter: 'read-only', allowedTools: ['Read'], source: 'builtin',
        grantScope: 'builtin', warnings: [], offered: true,
      },
      {
        id: 'docs-writer', displayName: 'Docs Writer', description: 'Writes docs.',
        charter: 'read-write', allowedTools: ['Write'], source: 'personal',
        grantScope: 'user',
        path: '/home/d/.youcoded/specialists/docs-writer.md', warnings: [], offered: true,
      },
      {
        // A helper the PROJECT ships — same shape, narrower grant.
        id: 'repo-reviewer', displayName: 'Repo Reviewer', description: 'Reviews this repo.',
        charter: 'read-only', allowedTools: ['Read'], source: 'claude-code',
        grantScope: 'project',
        path: '/work/proj/.claude/agents/repo-reviewer.md', warnings: [], offered: true,
      },
    ],
    skipped: [],
    folders: { personal: '/home/d/.youcoded/specialists', claudeUser: '/home/d/.claude/agents' },
  };

  it('offers Always allow for a built-in hire, once resolved — never optimistically', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({ requestId: 'native-builtin', input: { description: 'x', agent: 'explorer', prompt: 'y', work_dir: '.' } }),
      'cwd-builtin',
    );
    // Default-closed: not shown before the lookup resolves (built-ins are in
    // the very first list result, but that result is still an async call).
    expect(screen.queryByText(/always allow/i)).toBeNull();
    await waitFor(() => expect(screen.getByText(/always allow/i)).toBeTruthy());
  });

  // The grant carries the file's content hash, so it is offered for a personal hire, and the card must SAY its
  // width: a helper in your own folder is granted everywhere, a repo's helper in that repo only.
  it('offers Always allow for a helper in the user\'s own folder, and says it covers every project', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({ requestId: 'native-personal', input: { description: 'x', agent: 'docs-writer', prompt: 'y', work_dir: '.' } }),
      'cwd-personal',
    );
    await waitFor(() => expect(toolCard().textContent).toContain('Docs Writer'));
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in every project/i)).toBeTruthy();
    // The other half of the promise: an edit re-asks. If this sentence is ever
    // dropped, the fingerprint behaviour becomes invisible to the person
    // relying on it.
    expect(screen.getByText(/asked again/i)).toBeTruthy();
  });

  it('offers Always allow for a project-shipped helper, but scoped to that project only', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({ requestId: 'native-project', input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: '.' } }),
      '/work/proj',
    );
    await waitFor(() => expect(toolCard().textContent).toContain('Repo Reviewer'));
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    // Names the folder, and never claims the wider grant.
    expect(screen.getByText(/proj only/i)).toBeTruthy();
    expect(screen.queryByText(/in every project/i)).toBeNull();
  });

  // The note names the folder the grant is pinned to: work_dir resolved against the session folder, not the
  // session folder itself when the call narrowed.
  it('names the session folder when the hire did not narrow (work_dir ".")', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({
        requestId: 'native-project-dot',
        input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: '.' },
      }),
      '/work/proj',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in proj only/i)).toBeTruthy();
  });

  it('names the work_dir folder when the hire narrowed to one — trailing slash and all', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({
        requestId: 'native-project-elsewhere',
        input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: '/other/place/' },
      }),
      '/work/proj',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in place only/i)).toBeTruthy();
    // The session folder is NOT what this grant covers, so it must not be named.
    expect(screen.queryByText(/in proj only/i)).toBeNull();
  });

  // Resolved as tools/task.ts does it, so './' and '..' never read as folders named "." and "..".
  it('resolves "./" to the session folder, not a folder named "."', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({
        requestId: 'native-project-dot-slash',
        input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: './' },
      }),
      '/work/proj',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in proj only/i)).toBeTruthy();
    expect(screen.queryByText(/in \. only/)).toBeNull();
  });

  it('walks ".." up from the session folder instead of naming a folder ".."', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({
        requestId: 'native-project-dotdot',
        input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: '..' },
      }),
      '/work/proj',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in work only/i)).toBeTruthy();
  });

  it('resolves a relative sibling path against the session folder', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({
        requestId: 'native-project-sibling',
        input: { description: 'x', agent: 'repo-reviewer', prompt: 'y', work_dir: '../other' },
      }),
      '/work/proj',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: /always allow/i })).toBeTruthy());
    expect(screen.getByText(/in other only/i)).toBeTruthy();
    expect(screen.queryByText(/in proj only/i)).toBeNull();
  });

  // A hire with no work_dir has no permission subject, so no rule would be minted and the button would promise
  // nothing.
  it('never offers Always allow for a hire with no work_dir', async () => {
    mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({ requestId: 'native-no-workdir', input: { description: 'x', agent: 'docs-writer', prompt: 'y' } }),
      'cwd-personal',
    );
    // The definition DOES resolve — this is not the default-closed case — so
    // wait for the envelope before asserting the button's absence.
    await waitFor(() => expect(toolCard().textContent).toContain('Docs Writer'));
    expect(screen.queryByRole('button', { name: /always allow/i })).toBeNull();
    // …and no note promising a width either.
    expect(screen.queryByText(/in every project/i)).toBeNull();
  });

  it('never offers Always allow for an unresolved (unknown) hire', async () => {
    const list = mockSpecialistsList(roster);
    renderTaskCard(
      taskCall({ requestId: 'native-unknown', input: { description: 'x', agent: 'totally-unknown-agent', prompt: 'y' } }),
      'cwd-unknown',
    );
    // Give the initial load AND the one retry-on-miss time to resolve — the
    // id is genuinely absent from every response, so it never resolves.
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/always allow/i)).toBeNull();
  });
});

// Only a hire card uses the real cwd: a Read/Write/Bash card must not force a per-project specialists.list()
// disk read.
describe('a non-hire tool card', () => {
  it('never asks the backend to read its own project\'s specialist folders', async () => {
    const list = mockSpecialistsList({
      definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' },
    });
    renderTaskCard(
      {
        toolUseId: 'tc-read-1',
        toolName: 'Read',
        input: { file_path: '/proj/foo.ts' },
        status: 'complete',
      } as ToolCallState,
      'cwd-non-hire-should-never-be-read',
    );
    // One waiting for a Yes too: that card can also show a hire. The hire tests above show a real read is seen here.
    renderTaskCard({ toolUseId: 'tc-ask', toolName: 'Read', input: { file_path: '/proj/foo.ts' }, status: 'awaiting-approval', requestId: 'native-read' } as ToolCallState, 'cwd-non-hire-should-never-be-read');
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(list).not.toHaveBeenCalledWith(
      expect.objectContaining({ cwd: 'cwd-non-hire-should-never-be-read' }),
    );
  });
});

// ── What Yes grants, per origin; the words are rendered directly because the copy is pinned. ──
describe('the hire consent card, per origin', () => {
  const base = { description: '', warnings: [] as string[], offered: true };
  const hire = { description: 'x', agent: 'whoever', prompt: 'y', work_dir: '.' };

  function renderEnvelope(definition?: SpecialistDefinitionView) {
    mockSpecialistsList({ definitions: [], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    return render(<HireCard input={hire} definition={definition} cwd="/work/proj" />);
  }
  const text = () => screen.getByTestId('specialist-envelope').textContent ?? '';

  it('built-in + read-only: names the folder, and warns about nothing', () => {
    renderEnvelope({
      ...base, id: 'explorer', displayName: 'Explorer', charter: 'read-only',
      allowedTools: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'],
      source: 'builtin', grantScope: 'builtin',
    });
    expect(text()).toContain('Hire the Explorer?');
    expect(text()).toContain('CanRead files in proj, using Read, Glob, Grep, WebFetch, WebSearch');
    expect(text()).toContain("Can'tEdit files or run commands.");
    expect(text()).not.toContain('From');
    // A built-in's instructions ARE YouCoded's, so there is nothing to distrust.
    expect(screen.queryByText(/Its instructions come from a file/)).toBeNull();
    // Read-only footer: a helper that cannot write cannot delete either, so
    // promising a deletion check here would describe a check that never fires.
    expect(text()).toContain('Secrets and anything outside proj still come to you.');
    expect(text()).not.toContain('Deleting things');
  });

  it('built-in + read-write: says it may edit files and run commands, and the footer adds deleting', () => {
    renderEnvelope({
      ...base, id: 'worker', displayName: 'Worker', charter: 'read-write',
      allowedTools: ['Read', 'Write', 'Edit', 'Bash'], source: 'builtin', grantScope: 'builtin',
    });
    expect(text()).toContain('Hire the Worker?');
    expect(text()).toContain('CanEdit files and run commands in proj without asking again, using Read, Write, Edit, Bash');
    expect(text()).toContain('Still asksDeleting things, secrets, and anything outside proj.');
  });

  it("project file: names .claude/agents and warns that the instructions came with the project", () => {
    renderEnvelope({
      ...base, id: 'code-reviewer', displayName: 'code-reviewer', charter: 'read-write',
      allowedTools: ['Read', 'Write', 'Edit', 'Bash'], source: 'claude-code', grantScope: 'project',
      path: '/work/proj/.claude/agents/code-reviewer.md',
    });
    expect(text()).toContain('From.claude/agents/code-reviewer.md in this project');
    expect(text()).toContain('Edit files and run commands in proj without asking again');
    expect(screen.getByText(/Only approve it if you trust where this project came from/)).toBeTruthy();
  });

  it('personal folder: names the file, and a helper with no Bash never claims it can run commands', () => {
    renderEnvelope({
      ...base, id: 'docs-writer', displayName: 'docs-writer', charter: 'read-write',
      allowedTools: ['Read', 'Write', 'Edit'], source: 'personal', grantScope: 'user',
      path: '/home/d/.youcoded/specialists/docs-writer.md',
    });
    expect(text()).toContain('Fromdocs-writer.md in your specialists folder');
    expect(text()).not.toContain('run commands in proj');
    expect(text()).toContain('CanEdit files in proj without asking again, using Read, Write, Edit');
    expect(text()).toContain("Can'tRun commands. Deleting things, secrets, and anything outside proj still come to you.");
    expect(screen.getByText(/Open the file if you're not sure what it does/)).toBeTruthy();
  });

  it('~/.claude/agents: names that folder rather than the project one', () => {
    renderEnvelope({
      ...base, id: 'foo', displayName: 'foo', charter: 'read-only',
      allowedTools: ['Read'], source: 'claude-code', grantScope: 'user',
      path: '/home/d/.claude/agents/foo.md',
    });
    expect(text()).toContain('From~/.claude/agents/foo.md');
    expect(text()).toContain('CanRead files in proj');
    expect(text()).not.toContain('without asking again');
    expect(screen.getByText(/Open the file if you're not sure what it does/)).toBeTruthy();
  });

  it('unknown definition: promises nothing, and invents no trust verdict either', () => {
    renderEnvelope(undefined);
    expect(text()).toContain('Its tools and limits are unknown. Approve only if you know this specialist.');
    expect(text()).toContain('Not known: this specialist could not be looked up');
    expect(text()).not.toMatch(/without asking again|Read files/);
    expect(screen.queryByText(/Its instructions come from a file/)).toBeNull();
  });
});

describe('a hire card in a chat whose assistant has tools switched off', () => {
  it('names only the tools the helper will really get, and promises no commands', () => {
    mockSpecialistsList({ definitions: [], skipped: [], folders: { personal: '', claudeUser: '' } });
    render(<HireCard
      input={{ agent: 'worker', prompt: 'y', work_dir: '.' }}
      definition={{ id: 'worker', displayName: 'Worker', description: 'Does work.', charter: 'read-write',
        allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'WebFetch'], source: 'builtin', grantScope: 'builtin', warnings: [], offered: true }}
      blockedTools={['Bash', 'BashOutput', 'KillShell', 'AskAgent', 'WebFetch', 'WebSearch']}
    />);
    const card = screen.getByTestId('specialist-envelope').textContent!;
    expect(card).toContain('using Read, Write, Edit');
    expect(card).toContain("Can'tRun commands.");
    expect(card).not.toMatch(/Bash|WebFetch|and run commands/);
  });
});

describe('a hire with no model to run on', () => {
  const builtin = {
    id: 'explorer', displayName: 'Explorer', description: 'Finds things.', charter: 'read-only' as const,
    allowedTools: ['Read'], source: 'builtin' as const, grantScope: 'builtin' as const, warnings: [], offered: true,
  };
  const call = (requestId: string, automaticModels: Record<string, string>) => taskCall({
    requestId, automaticModels, input: { description: 'x', agent: 'explorer', prompt: 'y', work_dir: '.' },
  });

  it('offers no Yes and no Always allow, only No and the way to choose a model', async () => {
    mockSpecialistsList({ definitions: [builtin], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    renderTaskCard(call('native-blocked', {}), 'cwd-blocked');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose specialist models' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
  });

  it('keeps Yes where the provider has its own model for it', async () => {
    mockSpecialistsList({ definitions: [builtin], skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    renderTaskCard(call('native-fine', { budget: 'gpt-5.6-terra' }), 'cwd-fine');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
  });
});
