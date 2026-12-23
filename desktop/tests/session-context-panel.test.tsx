// @vitest-environment jsdom
// The panel's own rendering rules — the ones a person would notice.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// The panel opens files through the artifact drawer; a test only needs the call
// not to explode.
vi.mock('../src/renderer/hooks/useOpenFilepath', () => ({ useOpenFilepath: () => vi.fn() }));

import SessionContextPopup from '../src/renderer/components/SessionContextPopup';
import type { SessionContext } from '../src/shared/types';

afterEach(cleanup);

function show(context: Partial<SessionContext>) {
  render(<SessionContextPopup open onClose={() => {}} sessionId="s1" context={context as SessionContext} />);
}

describe('the context window is shown as its nameplate', () => {
  // A million-token window must not read as a four-digit count of thousands.
  it.each([
    [1_048_576, '1M tokens'],
    [1_500_000, '1.5M tokens'],
    [200_000, '200k tokens'],
    [16_384, '16k tokens'],
    [900, '900 tokens'],
  ])('%i renders as %s', (tokens, expected) => {
    show({ contextWindowTokens: tokens, skills: [], tools: ['Read'] });
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('does not call an unknown window small', () => {
    show({ contextWindowTokens: null, assembledBy: 'youcoded', skills: [], tools: ['Read'], skillListWithheld: true,
      projectInstructions: { path: '/w/CLAUDE.md', truncated: true } });
    expect(screen.getByText('How much it can hold at once')).toBeInTheDocument();
  });

  it('says who set it rather than guessing a number', () => {
    show({ contextWindowTokens: null, assembledBy: 'claude-code', skills: [], tools: null });
    expect(screen.getByText('Set by Claude Code')).toBeInTheDocument();
  });
});

describe('rules are sorted by where they apply', () => {
  // The every-project file belongs on Global; the Project tab holds only what this folder adds.
  const withUser: Partial<SessionContext> = {
    assembledBy: 'claude-code', skills: [], tools: null, contextWindowTokens: null,
    projectInstructions: { path: '/w/CLAUDE.md', truncated: false },
    userInstructions: { path: '/home/me/.claude/CLAUDE.md', truncated: false },
  };

  it('reuses file rows for every captured ancestor and marks a shortened parent', () => {
    show({ assembledBy: 'youcoded', projectInstructionFiles: [
      { path: '/workspace/AGENTS.md', truncated: true, note: 'Outlined parent', notUsed: 'CLAUDE.md' },
      { path: '/workspace/repo/CLAUDE.md', truncated: false },
    ], skills: [], tools: [] });
    expect(screen.getByText('Not everything fit')).toBeInTheDocument();
    // Short, named summary — never "file(s)" or a bare count.
    expect(screen.getByText('Shortened · AGENTS.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    // Folder names, not long paths; an unused same-folder file is named. The engine's model-facing note is
    // not shown.
    expect(screen.getByText('From the “workspace” folder · Shortened to fit this model · CLAUDE.md here not used')).toBeInTheDocument();
    expect(screen.queryByText(/Outlined parent/)).toBeNull();
    expect(screen.getByText('Read before every chat in this project')).toBeInTheDocument();
  });

  it('counts the captured chain on Overview and keeps the same rows on Project', () => {
    show({ assembledBy: 'youcoded', projectInstructionFiles: [
      { path: '/workspace/AGENTS.md', truncated: false },
      { path: '/workspace/repo/CLAUDE.md', truncated: false },
    ], skills: [], tools: ['Read'] });
    expect(screen.getByText(/2 rules files/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('From the “workspace” folder')).toBeInTheDocument();
    expect(screen.getByText('Read before every chat in this project')).toBeInTheDocument();
  });

  it('counts the project file and your own file on separate Overview rows', () => {
    show(withUser);
    expect(screen.getByText('Only in this project · 1 rules file')).toBeInTheDocument();
    expect(screen.getByText('The same in every project · 1 rules file')).toBeInTheDocument();
  });

  it('puts the project file on Project and your every-project file on Global, never both on one', () => {
    show(withUser);
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('Read before every chat in this project')).toBeInTheDocument();
    expect(screen.queryByText('Read before every chat, in every project')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('Read before every chat, in every project')).toBeInTheDocument();
    expect(screen.queryByText('Read before every chat in this project')).toBeNull();
  });

  it('a file nobody shortened claims nothing about how it was read', () => {
    // A Claude Code chat makes no claim about reading or shortening the file.
    show(withUser);
    for (const tab of ['Project context', 'Global context']) {
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      expect(screen.queryByText(/Read in full/)).toBeNull();
      expect(screen.queryByText(/didn’t shorten it/)).toBeNull();
    }
  });

  it('a native chat says plainly that it has no every-project file, rather than showing nothing', () => {
    show({ assembledBy: 'youcoded', skills: [], tools: ['Read'], contextWindowTokens: 8000 });
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    // The engine reads the every-project file now, so the old "project folders only" line is gone.
    expect(screen.getByText('No every-project rules file')).toBeInTheDocument();
    expect(screen.queryByText(/from the project’s folders only/)).toBeNull();
  });
});

describe('skills and tools are sorted by where they come from', () => {
  const mixed: Partial<SessionContext> = {
    assembledBy: 'youcoded', contextWindowTokens: 200_000, skillsOffered: true,
    skills: [
      { id: 'p:everywhere', label: 'everywhere', description: 'installed for all', scope: 'global' },
      { id: 'local-one', label: 'local-one', description: 'this folder only', scope: 'project' },
      // A record without `scope` is filed under Global.
      { id: 'p:old', label: 'old-record', description: 'no scope' },
    ],
    tools: ['Read', 'Bash', 'mcp__calendar__list_events', 'mcp__calendar__create_event'],
  };

  it('a project skill shows on Project only, and the rest on Global', () => {
    show(mixed);
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('everywhere')).toBeInTheDocument();
    expect(screen.getByText('old-record')).toBeInTheDocument();
    expect(screen.queryByText('local-one')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('local-one')).toBeInTheDocument();
    expect(screen.queryByText('everywhere')).toBeNull();
  });

  it('an add-on is one row naming how many tools it brought, not a row per tool', () => {
    show(mixed);
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('calendar connection')).toBeInTheDocument();
    expect(screen.queryByText('mcp__calendar__list_events')).toBeNull();
    // Built-in tools are ONE row that lists them when opened.
    expect(screen.queryByText('Read')).toBeNull();
    fireEvent.click(screen.getByText('Built into YouCoded'));
    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });

  it('a long list shows five rows and a button naming the full count', () => {
    show({ ...mixed, skills: Array.from({ length: 12 }, (_, n) => ({ id: `p:s${n}`, label: `skill-${n}`, scope: 'global' as const })) });
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('skill-4')).toBeInTheDocument();
    expect(screen.queryByText('skill-5')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(screen.getByText('skill-11')).toBeInTheDocument();
  });

  it('a model never told about its skills is warned on each tab that has skills, and Overview leads there', () => {
    // The warning about skills not being offered.
    show({ ...mixed, skillsOffered: false });
    fireEvent.click(screen.getByText('Your skills'));
    expect(screen.getByRole('tab', { name: 'Global context' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('The assistant wasn’t told about these')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('The assistant wasn’t told about these')).toBeInTheDocument();
  });

  it('a project with nothing of its own says so instead of showing a blank tab', () => {
    show({ assembledBy: 'youcoded', skills: [], tools: ['Read'], contextWindowTokens: 8000 });
    expect(screen.getByText('Nothing is specific to this project')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('No rules file for this project')).toBeInTheDocument();
    expect(screen.getByText('No skills of its own')).toBeInTheDocument();
  });
});

describe('a Claude Code chat never claims what it cannot know', () => {
  const cc: Partial<SessionContext> = {
    assembledBy: 'claude-code', contextWindowTokens: null,
    systemPrompt: null, systemPromptSections: null, tools: null,
    skills: [{ id: 'a:one', label: 'one', description: 'first' }], skillsOffered: true,
  };

  it('names the engine, and what it keeps to itself, on Overview', () => {
    show(cc);
    expect(screen.getByText('Runs this chat')).toBeInTheDocument();
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText(/may not be 100% accurate/)).toBeInTheDocument();
  });

  it('does not present an unknown tool set as an empty one', () => {
    show(cc);
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    // "no tools — the assistant can only talk" would be a lie in the more
    // alarming direction: it reads as a capability this chat lacks.
    expect(screen.queryByText(/can only talk/)).toBeNull();
    expect(screen.getByText('Chosen by Claude Code')).toBeInTheDocument();
  });

  it('says the system instructions are Claude Code’s, not that there are none', () => {
    show(cc);
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.queryByText(/Nothing was reported/)).toBeNull();
    expect(screen.getByText('Written by Claude Code')).toBeInTheDocument();
  });

  it('a NATIVE chat with no tools still says so plainly', () => {
    // The other side of the same coin: when we DO know the tool set is empty,
    // that is a fact about the chat and must still be stated.
    show({ assembledBy: 'youcoded', tools: [], skills: [], contextWindowTokens: 8000 });
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText(/can only talk/)).toBeInTheDocument();
  });
});

describe('an Antigravity chat', () => {
  // The same panel and the same honesty as a Claude Code chat, with Antigravity's name wherever the engine is named, and the extra
  // things agy reports drawn in the panel's existing row shapes.
  const agy: Partial<SessionContext> = {
    assembledBy: 'antigravity', modelLabel: 'Gemini 4 Neon', contextWindowTokens: null, systemPrompt: null, systemPromptSections: null, tools: null,
    droppedMcpServers: [], skillsOffered: true, userInstructions: null,
    projectInstructions: { path: '/w/app/AGENTS.md', truncated: false },
    projectInstructionFiles: [
      { path: '/w/GEMINI.md', truncated: false },
      { path: '/w/app/GEMINI.md', truncated: false },
      { path: '/w/app/.agents/rules/style.md', truncated: false },
      { path: '/w/app/AGENTS.md', truncated: false },
    ],
    globalInstructionFiles: [{ path: '/h/.gemini/GEMINI.md', truncated: false }, { path: '/p/demo/rules/AGENTS.md', truncated: false, plugin: 'demo' }],
    skills: [{ id: 'deploy', label: 'deploy', description: 'Ship it', scope: 'project' }, { id: 'hello', label: 'hello', description: 'Say hello', scope: 'global' }],
    offeredCommands: [{ name: 'goal', description: 'Run until done.' }],
    engineFacts: { effort: 'High', mode: 'Default', plan: 'Google AI Pro', version: '1.6.1' },
    toolServers: [{ name: 'youcoded', source: 'youcoded', enabled: true }, { name: 'sqlite', source: 'settings', enabled: false }, { name: 'pmcp', source: 'plugin', plugin: 'demo', enabled: true }],
    plugins: [{ name: 'demo', enabled: true, skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: [] }],
    hookFiles: [{ path: '/w/app/.agents/hooks.json', scope: 'project', hooks: [{ name: 'lint', enabled: true, events: ['PostToolUse'] }, { name: 'gate', enabled: false, events: [] }] }],
  };

  it('names Antigravity as the engine, carries the same "may not be 100% accurate" note, and lists what agy reported', () => {
    show(agy);
    expect(screen.getByText('This chat is running on Antigravity,')).toBeInTheDocument();
    expect(screen.getByText(/This menu may not be 100% accurate/)).toBeInTheDocument();
    expect(screen.getByText('Antigravity 1.6.1')).toBeInTheDocument();
    expect(screen.getByText('Set by Antigravity')).toBeInTheDocument();
    expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    // The engine's other facts ride the Model row's second line, so the Overview keeps Claude Code's three Engine rows.
    expect(screen.getByText('High effort · Default mode · Google AI Pro plan')).toBeInTheDocument();
    for (const gone of ['Effort', 'Mode', 'Plan', 'Antigravity version']) expect(screen.queryByText(gone)).toBeNull();
    expect(screen.getByText('The same in every project · 2 rules files · 1 skill')).toBeInTheDocument();
    expect(screen.queryByText(/Claude Code/)).toBeNull();
    expect(screen.queryByText('Not everything fit')).toBeNull();
  });

  it('Global: every-project files by origin, what else it offered (no claim of origin), add-ons, plugins; the prompt and tools as Antigravity’s own', () => {
    show(agy);
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('Read before every chat, in every project')).toBeInTheDocument();
    // The plugin's rules file and its add-on both say where they came from.
    expect(screen.getAllByText('From the “demo” plugin')).toHaveLength(2);
    expect(screen.getByText('Offered by Antigravity')).toBeInTheDocument();
    expect(screen.queryByText(/Built into Antigravity/)).toBeNull();
    expect(screen.getByText('Written by Antigravity')).toBeInTheDocument();
    expect(screen.getByText('Chosen by Antigravity')).toBeInTheDocument();
    expect(screen.getByText('youcoded connection')).toBeInTheDocument();
    // "Off" — the app's one word for a switched-off add-on, plugin or hook.
    expect(screen.getByText('sqlite connection').closest('[class]')!.parentElement!.textContent).toContain('Off');
    expect(screen.getByText('pmcp connection')).toBeInTheDocument();
    expect(screen.getByText('demo plugin')).toBeInTheDocument();
    expect(screen.getByText('1 skill · 1 rules file · 1 connection')).toBeInTheDocument();
    // No global hooks file: no Hooks group at all (no new "none" wording).
    expect(screen.queryByText('Hooks')).toBeNull();
    for (const gone of [/Turned off/, /YouCoded’s own/, /Set up in/, /No hooks/, /Nothing in it/]) expect(screen.queryByText(gone)).toBeNull();
  });

  it('Project: the whole chain, every file of the chat’s own folder as this project’s, and the project hooks file', () => {
    show(agy);
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    expect(screen.getByText('From the “w” folder')).toBeInTheDocument();
    // GEMINI.md, .agents/rules/style.md and AGENTS.md all belong to /w/app — never "From the “rules” folder".
    expect(screen.getAllByText('Read before every chat in this project')).toHaveLength(3);
    expect(screen.queryByText(/“rules” folder/)).toBeNull();
    expect(screen.getByText('hooks.json')).toBeInTheDocument();
    expect(screen.getByText('lint, gate (off)')).toBeInTheDocument();
    expect(screen.getByText('deploy')).toBeInTheDocument();
  });

  it('leaves the plugins group out when Antigravity’s list could not be had, rather than saying there are none', () => {
    show({ ...agy, plugins: undefined });
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.queryByText('Plugins')).toBeNull();
    expect(screen.queryByText('No plugins')).toBeNull();
  });

  it('a switched-off plugin says "Off", like an add-on', () => {
    show({ ...agy, plugins: [{ name: 'old', enabled: false, skills: [], rules: [], mcpServers: [], hooks: [] }] });
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText('old plugin')).toBeInTheDocument();
    expect(screen.getAllByText('Off').length).toBeGreaterThanOrEqual(2); // the plugin and the sqlite connection
  });
});
