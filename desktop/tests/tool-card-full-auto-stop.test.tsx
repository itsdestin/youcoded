// @vitest-environment jsdom
/**
 * Pins the full-auto safety-stop footer (ToolCard.tsx; spec 2026-08-12, M5 2b).
 *
 * Condition, exactly: permissionMode === 'full-auto' && denyListed. Everything
 * else — ask/auto-edit modes, CC asks with no mode, external asks, budget
 * gates — keeps the generic row, and the suites for those pin it from their
 * side. The footer re-labels the SAME decisions (allow once / deny / open the
 * consequence confirm); it must never change what is sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import React from 'react';
import ToolCard from '../src/renderer/components/ToolCard';
import { bashNoGrantNote } from '../src/shared/bash-grant-shapes';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

const respondToPermission = vi.fn().mockResolvedValue(true);

beforeEach(() => {
  respondToPermission.mockClear();
  (window as any).claude = { session: { respondToPermission }, remote: { broadcastAction: vi.fn() } };
});

afterEach(cleanup);

const stopTool = (over: Partial<ToolCallState> = {}): ToolCallState => ({
  id: 'tool-1',
  toolName: 'Bash',
  input: { command: 'git push origin master' },
  status: 'awaiting-approval',
  requestId: 'native-abc123',
  denyListed: true,
  permissionMode: 'full-auto',
  ...over,
} as ToolCallState);

const renderCard = (tool: ToolCallState) =>
  render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);

describe('passwordless admin approval choices', () => {
  it.each(['sudo bash', 'sudo -s'])('are not offered for %s, which runs whatever it is given', (command) => {
    renderCard(stopTool({ input: { command }, floorStop: 'admin' }));
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });
  it.each([
    ['command', 'Only this exact command'], ['full-auto', 'Always allow in Full Auto'], ['session', 'Allow all for this session'],
  ])('sends only the chosen %s scope after the final confirmation', async (scope, label) => {
    renderCard(stopTool({ input: { command: 'sudo true' }, floorStop: 'admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(screen.getByRole('radio', { name: 'Only this exact command' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: label }));
    expect(respondToPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledWith('native-abc123', { decision: { behavior: 'allow' }, adminApprovalScope: scope }));
  });
  it.each([
    ['ask', 'admin'], ['auto-edit', 'admin'], ['full-auto', 'admin'], ['full-auto', undefined],
  ] as const)('offers the session and saved scopes in %s mode with floor %s without approving on open', (permissionMode, floorStop) => {
    renderCard(stopTool({ input: { command: 'sudo systemctl restart example' }, floorStop, permissionMode }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    expect(screen.getByText('Only this exact command')).toBeTruthy();
    expect(screen.getByText('Always allow in Full Auto')).toBeTruthy();
    expect(screen.getByText('Allow all for this session')).toBeTruthy();
    expect(screen.getByText(/Password entry is still required/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm and run' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Nevermind, allow once' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' }).classList.contains('bg-red-400/60')).toBe(true);
  });
});

describe('full-auto safety stop', () => {
  it('explains an outside-folder edit and asks before granting all outside folders for this session', async () => {
    renderCard(stopTool({ toolName: 'Edit', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true }));
    expect(screen.getByText('Stopped before editing outside this project')).toBeTruthy();
    expect(screen.getByText(/Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    expect(screen.getByText(/all outside folders/i)).toBeTruthy();
    expect(screen.getByText(/specialists/i)).toBeTruthy();
    expect(screen.getByText(/resum/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm and edit' }).classList.contains('bg-green-400/60')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and edit' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true });
  });

  it('uses the standard blue Always allow color on outside edits and push safety stops', () => {
    const colors = (button: HTMLElement) => [...button.classList].filter((name) => /^(bg-|hover:bg-|text-blue)/.test(name));
    renderCard(stopTool({ permissionMode: 'ask' }));
    const standard = colors(screen.getByRole('button', { name: 'Always allow' }));
    expect(standard).toContain('bg-blue-600/60');
    cleanup();
    renderCard(stopTool({ toolName: 'Write', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true }));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(colors(screen.getByRole('button', { name: 'Allow for this session' }))).toEqual(standard);
    cleanup();
    renderCard(stopTool());
    expect(colors(screen.getByRole('button', { name: 'Always allow' }))).toEqual(standard);
  });

  it('explains a specialist safety stop in Full Auto and never offers the outside edit grant', () => {
    renderCard(stopTool({ specialist: { childId: 'child-1', agentType: 'worker', title: 'Wanda' } }));
    expect(screen.getByText(/specialist/i)).toBeTruthy();
    expect(screen.getByText(/Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
  });

  it('explains a specialist repeated-call stop in Full Auto', () => {
    renderCard(stopTool({ toolName: 'doom_loop', input: { repeated: 'Edit' }, denyListed: false,
      specialist: { childId: 'child-1', agentType: 'worker', title: 'Wanda' } }));
    expect(screen.getAllByText(/repeating/i).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
  });

  it('renders Run it / Deny / Always allow with the per-family copy', () => {
    renderCard(stopTool());
    expect(screen.getByRole('button', { name: 'Run it' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^yes$/i })).toBeNull();
    expect(screen.getByText('Stopped before pushing code')).toBeTruthy();
    expect(
      screen.getByText('Full auto still stops here — this changes your published code.'),
    ).toBeTruthy();
  });

  it('keeps the generic row for ask-mode + denyListed', () => {
    renderCard(stopTool({ permissionMode: 'ask' }));
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run it' })).toBeNull();
  });

  it('keeps the generic row when permissionMode is absent (CC asks and old remote peers)', () => {
    renderCard(stopTool({ permissionMode: undefined }));
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run it' })).toBeNull();
  });

  it('Run it sends a plain allow; Deny sends a deny — labels change, decisions do not', async () => {
    renderCard(stopTool());
    fireEvent.click(screen.getByRole('button', { name: 'Run it' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'allow' } });

    cleanup();
    respondToPermission.mockClear();
    renderCard(stopTool());
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'deny' } });
  });

  it('Always allow opens the shared consequence confirm — new copy, command echoed, nothing sent yet', () => {
    renderCard(stopTool());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    // M5 2c: the heading names what is actually granted. This command's only
    // option is the branch grant, so "this exact command" would be false —
    // approving it also covers `git push -u origin master`.
    expect(screen.getByText(/Always allow pushing to master/)).toBeTruthy();
    expect(screen.getByText('git push origin master')).toBeTruthy();
    expect(screen.getByText(/deleting or force-pushing the branch/)).toBeTruthy();
    expect(
      screen.getByText("This can delete files or change published code, and you won't be asked again in this project."),
    ).toBeTruthy();
  });

  it('falls back to the generic header when the command is unclassifiable', () => {
    // Deny-listed per the engine but not matching any family copy row — the
    // footer must degrade honestly rather than invent a consequence.
    renderCard(stopTool({ input: {} }));
    expect(screen.getByText('Stopped before a risky command')).toBeTruthy();
    expect(screen.getByText('Full auto still stops here.')).toBeTruthy();
  });
});

// WHY (2026-12-17): the always-asks list now reads each command of a longer line, so Full auto stops on more of them. The stop must still
// name what it stopped, from the same matcher, and a command too long to read to the end still gets a stop it can draw.
describe('full-auto stop for a listed command inside a longer line', () => {
  it.each([
    ['npm test\ngit push', 'Stopped before pushing code'], ['npm test&&git push origin main', 'Stopped before pushing code'],
    ['cd build;rm -rf out', 'Stopped before deleting files'], ['(cd a && rm -f x)', 'Stopped before deleting files'], ['git reset -q --hard HEAD~1', 'Stopped before undoing commits'],
  ])('%j names its family', (command, header) => {
    renderCard(stopTool({ input: { command } }));
    expect(screen.getByText(header)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run it' })).toBeTruthy();
  });

  it('a command past the reading limit still stops with a card that can be read and answered', () => {
    const command = `ls ${'a '.repeat(150_000)}; git push`;
    renderCard(stopTool({ input: { command }, floorStop: 'protected-config-check' }));
    expect(screen.getByText(/^Stopped/)).toBeTruthy();
    expect(screen.getByText(/^Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });
});

// The removal-target floor (harness rm-target.ts) forces a stop no saved grant
// can skip, so the band must not offer a grant it could never honour.
describe('full-auto stop for a removal the floor always asks about', () => {
  it('shows Run it / Deny and no Always allow', () => {
    renderCard(stopTool({ input: { command: 'rm -rf ~' }, floorStop: 'removal' }));
    expect(screen.getByRole('button', { name: 'Run it' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
    expect(screen.getByText('Stopped before deleting files')).toBeTruthy();
  });

  it('the generic row hides Always allow for the same ask outside Full auto', () => {
    renderCard(stopTool({ input: { command: 'rm -rf ~' }, floorStop: 'removal', permissionMode: 'ask' }));
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /always/i })).toBeNull();
  });
});

describe('full-auto stop for a command that names a secret file', () => {
  it('names the secret-file floor and offers no Always allow', () => {
    renderCard(stopTool({ input: { command: 'cat ~/.ssh/id_rsa' }, floorStop: 'secret-path' }));
    expect(screen.getByText('Stopped before using a secret file')).toBeTruthy();
    expect(screen.getByText('Full auto still stops here — this uses a file that holds passwords or keys.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run it' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });

  it('a command the deny-list can name keeps the deny-list wording', () => {
    renderCard(stopTool({ input: { command: 'rm ~/.ssh/old_key' }, floorStop: 'secret-path' }));
    expect(screen.getByText('Stopped before deleting files')).toBeTruthy();
  });
});

// Review F7: outside Full auto a floor's card lost "Always allow" with no word
// of why. One line now says it will always ask, and the reason.
describe('Ask-mode card forced by a floor', () => {
  // Each line claims only what the floor knows (re-review N11).
  it.each([
    ['removal', 'rm -rf ~', 'Always asks: this deletes a protected folder'],
    ['removal-if-empty', 'rm -rf "$BUILD_DIR"/', 'Always asks: this could delete a protected folder if a variable in it is empty'],
    ['removal-unknown', 'rm -rf $(pwd)', "Always asks: which folder this deletes can't be known in advance"],
    ['secret-path', 'cat ~/.ssh/id_rsa', 'Always asks: this uses a file that holds passwords or keys'],
    ['secret-maybe', 'cat .env*', 'Always asks: this could read a file that holds passwords or keys'],
  ] as const)('%s explains itself in one line', (floorStop, command, line) => {
    renderCard(stopTool({ input: { command }, floorStop, permissionMode: 'ask' }));
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /always/i })).toBeNull();
  });

  it('an ordinary ask shows no such line', () => {
    renderCard(stopTool({ input: { command: 'npm test' }, denyListed: false, permissionMode: 'ask' }));
    expect(screen.queryByText(/^Always asks:/)).toBeNull();
  });

  // The floor's line REPLACES the shape note, so the card never gives two reasons.
  it('a floor line replaces the no-grant shape note', () => {
    const shapeNote = bashNoGrantNote('git push');
    expect(shapeNote).toBeTruthy(); // sanity: this command really has a shape note
    renderCard(stopTool({ input: { command: 'git push' }, denyListed: false, permissionMode: 'ask' }));
    expect(screen.getByText(shapeNote!)).toBeTruthy();
    cleanup();
    renderCard(stopTool({ input: { command: 'git push' }, floorStop: 'secret-path', permissionMode: 'ask' }));
    expect(screen.queryByText(shapeNote!)).toBeNull();
    expect(screen.getByText('Always asks: this uses a file that holds passwords or keys')).toBeTruthy();
  });

  it('Full auto names a "could" floor as a possibility', () => {
    renderCard(stopTool({ input: { command: 'cat .env*' }, floorStop: 'secret-maybe' }));
    expect(screen.getByText('Stopped at a possible secret file')).toBeTruthy();
    expect(screen.getByText('Full auto still stops here — this could read a file that holds passwords or keys.')).toBeTruthy();
  });
});
