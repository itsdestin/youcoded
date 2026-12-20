// The folder-trust card names the folder Claude Code is asking about. On a narrow window Claude Code breaks a long
// path across lines; the card must show all of it (seen cut off on Destin's iPhone, 2026-12-12).
import { describe, it, expect } from 'vitest';
import { trustSummary } from '../src/renderer/components/PromptCard';
import { TRUST_PROMPT_TITLE } from '../src/shared/ink-select-parser';

const card = (description: string) => ({
  promptId: 'p', title: TRUST_PROMPT_TITLE, description,
  buttons: [{ label: 'Yes, I trust this folder', input: '1' }, { label: 'No, exit', input: '2' }],
}) as never;

const REST = 'Quick safety check: Is this a project you created or one you trust?';

describe('trust card: the folder it names', () => {
  it('reads a path on one line', () => {
    expect(trustSummary(card(`Accessing workspace:\n/home/me/project\n${REST}`))).toEqual({ name: 'project', path: '/home/me/project' });
  });
  it('joins a path Claude Code broke across lines', () => {
    const d = `Accessing workspace:\n/var/mobile/Containers/Data/Application/5A804446-E\n1B2-4C3D-9E8F-000000000000/Documents/YouCoded\n${REST}`;
    expect(trustSummary(card(d))).toEqual({
      name: 'YouCoded', path: '/var/mobile/Containers/Data/Application/5A804446-E1B2-4C3D-9E8F-000000000000/Documents/YouCoded',
    });
  });
});
