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
});

describe('a window of unknown size', () => {
  it('is not called small, even when something had to be shortened', () => {
    show({ contextWindowTokens: null, assembledBy: 'youcoded', skills: [], tools: ['Read'],
      projectInstructions: { path: '/w/CLAUDE.md', truncated: true } });
    expect(document.body.textContent).not.toMatch(/\bsmall\b/i);
  });
});

describe('rules are sorted by where they apply', () => {
  // The every-project file belongs on Global; the Project tab holds only what this folder adds.
  const withUser: Partial<SessionContext> = {
    assembledBy: 'claude-code', skills: [], tools: null, contextWindowTokens: null,
    projectInstructions: { path: '/w/PROJECT-RULES.md', truncated: false },
    userInstructions: { path: '/home/me/.claude/USER-RULES.md', truncated: false },
  };

  it('counts the project file and your own file on separate Overview rows', () => {
    show(withUser);
    expect(screen.getByText('Only in this project · 1 rules file')).toBeInTheDocument();
    expect(screen.getByText('The same in every project · 1 rules file')).toBeInTheDocument();
  });

  it('puts the project file on Project and your every-project file on Global, never both on one', () => {
    show(withUser);
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    // Told apart by the file each card names (the test's own two file names), not by the blurb.
    expect(screen.getByText(/PROJECT-RULES\.md/)).toBeInTheDocument();
    expect(screen.queryByText(/USER-RULES\.md/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
    expect(screen.getByText(/USER-RULES\.md/)).toBeInTheDocument();
    expect(screen.queryByText(/PROJECT-RULES\.md/)).toBeNull();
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

  it('Overview\'s skills row leads to the Global tab', () => {
    // #251 code review F2: the warning used to live on the one Skills tab.
    show({ ...mixed, skillsOffered: false });
    fireEvent.click(screen.getByText('Your skills'));
    expect(screen.getByRole('tab', { name: 'Global context' })).toHaveAttribute('aria-selected', 'true');
  });
});

// WHY these compare what each panel says rather than quoting it: what must hold is that a Claude Code chat
// (whose tools, prompt and window we cannot see) is never shown as "empty", that a cut skills list is flagged
// on every tab that lists skills, and that the counts follow the data.
function panelText(context: Partial<SessionContext>, tab?: string): string {
  const view = render(<SessionContextPopup open onClose={() => {}} sessionId="s1" context={context as SessionContext} />);
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }));
  const text = document.body.textContent ?? '';
  view.unmount();
  return text;
}

describe('a Claude Code chat never claims what it cannot know', () => {
  const cc: Partial<SessionContext> = {
    assembledBy: 'claude-code', contextWindowTokens: null,
    systemPrompt: null, systemPromptSections: null, tools: null,
    skills: [{ id: 'a:one', label: 'one', description: 'first' }], skillsOffered: true,
  };
  const nativeEmpty: Partial<SessionContext> = { assembledBy: 'youcoded', tools: [], skills: [], contextWindowTokens: 8000 };

  it('names the engine on Overview and does not print a made-up window size', () => {
    const text = panelText(cc);
    expect(text).toContain('Claude Code');
    expect(text).not.toMatch(/NaN|undefined|null|\b0 tokens/);
    // The engine is named only where it is the engine: a native chat must not claim it.
    expect(panelText(nativeEmpty)).not.toContain('Claude Code');
  });

  it('does not present an unknown tool set as an empty one, while a native chat with no tools still says so', () => {
    const ccTools = panelText(cc, 'Global context');
    const nativeTools = panelText(nativeEmpty, 'Global context');
    expect(ccTools).not.toMatch(/only talk/);
    expect(nativeTools).toMatch(/only talk/); // a KNOWN-empty tool set is a fact and must be stated
  });

  it('does not report unknown system instructions as "nothing reported"', () => {
    expect(panelText(cc, 'Global context')).not.toMatch(/nothing was reported/i);
  });
});

describe('what the panel flags and counts', () => {
  const mixed: Partial<SessionContext> = {
    assembledBy: 'youcoded', contextWindowTokens: 200_000, skillsOffered: true,
    skills: [
      { id: 'p:everywhere', label: 'everywhere', description: 'installed for all', scope: 'global' },
      { id: 'local-one', label: 'local-one', description: 'this folder only', scope: 'project' },
    ],
    tools: ['Read'],
  };

  it('a model never told about its skills is warned on each tab that has skills', () => {
    for (const tab of ['Global context', 'Project context']) {
      expect(panelText({ ...mixed, skillsOffered: false }, tab)).not.toBe(panelText({ ...mixed, skillsOffered: true }, tab));
    }
  });

  it('counts the captured chain of rules files, and marks a shortened parent', () => {
    const chain = (truncated: boolean): Partial<SessionContext> => ({
      assembledBy: 'youcoded', skills: [], tools: ['Read'],
      projectInstructionFiles: [
        { path: '/workspace/AGENTS.md', truncated },
        { path: '/workspace/repo/CLAUDE.md', truncated: false },
      ],
    });
    // The count sits on the Project rules label itself, not just anywhere on the popup.
    expect(panelText(chain(false), 'Project context')).toMatch(/Project rules\s*2(?!\d)/);
    // A shortened file is flagged on Overview and on the Project tab, unlike a whole one.
    expect(panelText(chain(true))).not.toBe(panelText(chain(false)));
    expect(panelText(chain(true), 'Project context')).not.toBe(panelText(chain(false), 'Project context'));
  });

  it('a native chat with nothing of its own still says something on the Project and Global tabs', () => {
    const empty: Partial<SessionContext> = { assembledBy: 'youcoded', skills: [], tools: ['Read'], contextWindowTokens: 8000 };
    // Each empty tab says what is missing (the fact), rather than showing a blank group.
    expect(panelText(empty, 'Project context')).toMatch(/no rules file/i);
    expect(panelText(empty, 'Project context')).toMatch(/no skills/i);
    expect(panelText(empty, 'Global context')).toMatch(/no skills/i);
  });
});


// The same panel and the same honesty as a Claude Code chat, with Antigravity named wherever the engine is, and the
// extra things agy reports listed.
describe('an Antigravity chat', () => {
  const agy: Partial<SessionContext> = {
    assembledBy: 'antigravity', modelLabel: 'Gemini 4 Neon', contextWindowTokens: null, systemPrompt: null, systemPromptSections: null, tools: null,
    droppedMcpServers: [], skillsOffered: true, userInstructions: null,
    projectInstructions: { path: '/w/app/AGENTS.md', truncated: false },
    projectInstructionFiles: [
      { path: '/w/GEMINI.md', truncated: false }, { path: '/w/app/GEMINI.md', truncated: false },
      { path: '/w/app/.agents/rules/style.md', truncated: false }, { path: '/w/app/AGENTS.md', truncated: false },
    ],
    globalInstructionFiles: [{ path: '/h/.gemini/GEMINI.md', truncated: false }, { path: '/p/demo/rules/AGENTS.md', truncated: false, plugin: 'demo' }],
    skills: [{ id: 'deploy', label: 'deploy', description: 'Ship it', scope: 'project' }, { id: 'hello', label: 'hello', description: 'Say hello', scope: 'global' }],
    offeredCommands: [{ name: 'goal', description: 'Run until done.' }],
    engineFacts: { effort: 'High', mode: 'Default', plan: 'Google AI Pro', version: '1.6.1' },
    toolServers: [{ name: 'youcoded', source: 'youcoded', enabled: true }, { name: 'sqlite', source: 'settings', enabled: false }, { name: 'pmcp', source: 'plugin', plugin: 'demo', enabled: true }],
    plugins: [{ name: 'demo', enabled: true, skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: [] }],
    hookFiles: [{ path: '/w/app/.agents/hooks.json', scope: 'project', hooks: [{ name: 'lint', enabled: true, events: ['PostToolUse'] }, { name: 'gate', enabled: false, events: [] }] }],
  };

  it('names Antigravity, never Claude Code, and lists the version, model and facts agy reported', () => {
    const text = panelText(agy);
    for (const fact of ['Antigravity 1.6.1', 'Gemini 4 Neon', 'High effort', 'Default mode', 'Google AI Pro']) expect(text).toContain(fact);
    expect(text).not.toContain('Claude Code');
    expect(text).not.toMatch(/NaN|undefined|\b0 tokens/);
    expect(text).toMatch(/100% accurate/); // the panel says it may not be
    for (const count of ['2 rules files', '1 skill']) expect(text).toContain(count);
  });

  it('lists every-project files, connections, plugins and offered commands on Global, with no hooks group when there are none', () => {
    const text = panelText(agy, 'Global context');
    for (const fact of ['youcoded connection', 'sqlite connection', 'pmcp connection', 'demo plugin', 'Offered by Antigravity', 'hello']) expect(text).toContain(fact);
    expect(text).not.toContain('hooks.json');
    expect(text.split('“demo” plugin')).toHaveLength(3); // the rules file and the add-on both say where they came from
    for (const count of ['1 rules file', '1 connection']) expect(text).toContain(count);
    expect(text).not.toContain('deploy');
    // A switched-off connection says so.
    expect(panelText(agy, 'Global context')).not.toBe(panelText({ ...agy, toolServers: agy.toolServers!.map((s) => ({ ...s, enabled: true })) }, 'Global context'));
  });

  it('keeps the whole chain and the hooks file on Project', () => {
    show(agy);
    fireEvent.click(screen.getByRole('tab', { name: 'Project context' }));
    // The chat folder's three files belong to this project, never to a folder called after their own parent.
    expect(document.body.textContent).not.toMatch(/“rules” folder/);
    expect(document.body.textContent).toContain('“w” folder'); // the parent folder's file says where it is from
    expect(screen.getByText('hooks.json')).toBeInTheDocument();
    expect(document.body.textContent).toContain('lint, gate (off)');
    expect(screen.getByText('deploy')).toBeInTheDocument();
  });

  it('leaves the plugins group out when the list could not be had, and marks a switched-off plugin', () => {
    expect(panelText({ ...agy, plugins: undefined }, 'Global context')).not.toContain('demo plugin');
    expect(panelText({ ...agy, plugins: undefined }, 'Global context')).not.toMatch(/no plugins/i);
    const plugin = (enabled: boolean) => panelText({ ...agy, plugins: [{ name: 'old', enabled, skills: [], rules: [], mcpServers: [], hooks: [] }] }, 'Global context');
    expect(plugin(false)).not.toBe(plugin(true));
  });
});
