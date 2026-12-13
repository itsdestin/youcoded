// @vitest-environment jsdom
// The panel's own rendering rules — the ones a person would notice.
import React from 'react';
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
  // Destin, 2026-09-10, on seeing "1049k tokens": a million-token window
  // rendered as a four-digit count of thousands, so the largest window the app
  // supports looked like a glitch.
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

describe('rules are sorted by where they apply', () => {
  // Destin, 2026-11-12 (#251): your every-project file belongs on Global, and
  // the Project tab holds only what this folder adds. Before, both sat on Project.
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
      // A record written before `scope` existed: filed under Global, where every skill used to be.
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
    expect(screen.getByText('calendar add-on')).toBeInTheDocument();
    expect(screen.queryByText('mcp__calendar__list_events')).toBeNull();
    // Deck round 1, T-4: built-in tools are ONE row that lists every tool when opened.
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

