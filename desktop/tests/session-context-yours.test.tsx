// @vitest-environment jsdom
// The pop-up's every-project file (there, missing, unreadable, shortened) and the `.claude` folder lists.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../src/renderer/hooks/useOpenFilepath', () => ({ useOpenFilepath: () => vi.fn() }));
const caps = vi.hoisted(() => ({ projectWrites: true }));
vi.mock('../src/renderer/platform', async (original) => ({
  ...(await original<typeof import('../src/renderer/platform')>()),
  getCapabilities: () => ({ openInOs: false, projectWrites: caps.projectWrites }),
}));

import SessionContextPopup from '../src/renderer/components/SessionContextPopup';
import { setConnectionMode } from '../src/renderer/platform';
import type { SessionContext } from '../src/shared/types';

const FILE = '/home/me/.claude/CLAUDE.md';
let disk: { ok: boolean; content?: string; error?: string };
const write = vi.fn(async (_p: string, _f: string, content: string) => { disk = { ok: true, content }; return { ok: true }; });
beforeEach(() => {
  caps.projectWrites = true;
  disk = { ok: true, content: '' };
  write.mockClear();
  (window as any).claude = { project: { readContextFile: vi.fn(async () => disk), writeContextFile: write } };
});
afterEach(cleanup);

const base: Partial<SessionContext> = { assembledBy: 'youcoded', skills: [], tools: ['Read'], contextWindowTokens: 200_000, userInstructionsPath: FILE, userInstructions: null };
function show(context: Partial<SessionContext>, tab = 'Global context') {
  render(<SessionContextPopup open onClose={() => {}} sessionId="s1" context={{ ...base, ...context } as SessionContext} />);
  fireEvent.click(screen.getByRole('tab', { name: tab }));
}

describe('no every-project file yet', () => {
  it('offers to add it, creates it in the editor, then says new chats will read it', async () => {
    show({});
    fireEvent.click(await screen.findByRole('button', { name: 'Add your instructions' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Edit CLAUDE.md' }), { target: { value: 'Plain words.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Added after this chat started · new chats will read it')).toBeInTheDocument();
    expect(write).toHaveBeenCalledWith('/home/me/.claude', FILE, 'Plain words.');
  });

  it('offers nothing where files cannot be saved', async () => {
    caps.projectWrites = false;
    show({});
    expect(screen.getByText('No every-project rules')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add your instructions' })).toBeNull();
  });

  // The computer saves files for a paired screen only inside a project, and this one is in no project.
  it('offers nothing on a paired screen, which may otherwise save files', () => {
    setConnectionMode('remote');
    try {
      show({});
      expect(screen.queryByRole('button', { name: 'Add your instructions' })).toBeNull();
      expect((window as any).claude.project.readContextFile).not.toHaveBeenCalled();
    } finally { setConnectionMode('local'); }
  });

  it('a chat whose engine does not read it offers nothing', () => {
    show({ assembledBy: 'antigravity', userInstructionsPath: undefined, tools: null });
    expect(screen.getByText('No every-project rules file')).toBeInTheDocument();
  });
});

describe('the file is there', () => {
  it('unreadable: says so in the error box, with Try again', async () => {
    disk = { ok: false, error: 'EACCES' };
    show({ userInstructions: { path: FILE, truncated: false, unreadable: true } });
    expect(await screen.findByRole('alert')).toHaveTextContent('so this chat started without it');
    disk = { ok: true, content: 'now fine' };
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Couldn’t be read when this chat started · new chats will read it')).toBeInTheDocument();
  });

  it('shortened: the strip’s facts and both tabs say so', () => {
    show({ userInstructions: { path: FILE, truncated: true } }, 'Overview');
    expect(screen.getByText('Not everything fit')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Your rules'));
    expect(screen.getByText('Shortened to fit this model')).toBeInTheDocument();
  });
});

describe('the folder lists', () => {
  const commands = Array.from({ length: 8 }, (_, i) => ({ name: `cmd${i}`, path: `/h/.claude/commands/cmd${i}.md`, scope: 'global' as const }));
  const context: Partial<SessionContext> = {
    commandFiles: commands,
    ruleFiles: [{ name: 'api.md', path: '/w/.claude/rules/api.md', scope: 'project', when: 'src/api/**' }],
    helperFiles: [{ name: 'tester', path: '/w/.claude/agents/tester.md', scope: 'project', description: 'Runs the tests' }],
  };

  it('puts each on the tab where its folder applies', () => {
    show(context);
    expect(screen.getByText('/cmd0')).toBeInTheDocument();
    expect(screen.queryByText('tester')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('api.md')).toBeInTheDocument();
    expect(screen.getByText('Read when it works on files matching src/api/**')).toBeInTheDocument();
    expect(screen.getByText('tester')).toBeInTheDocument();
    expect(screen.queryByText('/cmd0')).toBeNull();
  });

  it('keeps “Show all” open across tabs', () => {
    show(context);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 8' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('/cmd7')).toBeInTheDocument();
  });
});

describe('files pulled in with @ lines', () => {
  const imported = {
    userInstructions: { path: FILE, truncated: false },
    globalInstructionFiles: [{ path: FILE, truncated: false }, { path: '/home/me/system/global.md', truncated: true, importedBy: FILE }],
  };
  const project = {
    projectInstructionFiles: [
      { path: '/w/CLAUDE.md', truncated: false, skippedImports: [{ path: '/home/me/notes/private-plan.md', reason: 'outside' as const }, { path: '/w/.env', reason: 'private' as const }] },
      { path: '/w/docs/style.md', truncated: false, importedBy: '/w/CLAUDE.md' },
    ],
  };

  it('lists an imported file under the file that asked for it, and counts it when it was shortened', async () => {
    show(imported);
    expect(screen.getByText('global.md')).toBeInTheDocument();
    expect(screen.getByText('Imported by CLAUDE.md · Shortened to fit this model')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    expect(screen.getByText('Not everything fit')).toBeInTheDocument();
  });

  it('says what was not imported and why', () => {
    show(project, 'Project context');
    expect(screen.getByText('Imported by CLAUDE.md')).toBeInTheDocument();
    expect(screen.getByText('Read before every chat in this project')).toBeInTheDocument();
    expect(screen.getByText('private-plan.md')).toBeInTheDocument();
    expect(screen.getByText('Not imported: it is outside this project’s folder')).toBeInTheDocument();
    expect(screen.getByText('Not imported: it can hold passwords or keys')).toBeInTheDocument();
  });

  it('does not call the rules full when a line was left out', () => {
    show(project, 'Overview');
    expect(screen.queryByText(/this project’s full rules/)).toBeNull();
  });
});
