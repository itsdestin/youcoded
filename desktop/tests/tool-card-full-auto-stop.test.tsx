// @vitest-environment jsdom
/**
 * The full-auto safety-stop words show exactly when permissionMode === 'full-auto' &&
 * denyListed. They must never change what is sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { bashNoGrantNote } from '../src/shared/bash-grant-shapes';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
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
    ['command', 'Only this exact command'], ['full-auto', 'Always allow in Full auto'], ['session', 'Allow all for this session'],
  ])('sends only the chosen %s scope after the final confirmation', async (scope, label) => {
    renderCard(stopTool({ input: { command: 'sudo true' }, floorStop: 'admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(screen.getByText('Always allow admin commands?')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Only this exact command' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Only this exact command' }), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Always allow in Full auto' }));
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
    expect(screen.getByText('Always allow in Full auto')).toBeTruthy();
    expect(screen.getByText('Allow all for this session')).toBeTruthy();
    expect(screen.getByText(/Password entry is still required/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Just this once' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' }).closest('[data-ask-danger]')).toBeTruthy();
  });
});

describe('full-auto safety stop', () => {
  it('explains an outside-folder edit and asks before granting all outside folders for this session', async () => {
    render(<EscCloseProvider><ChatProvider><ToolCard tool={stopTool({ toolName: 'Edit', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true })} sessionId="s1" /></ChatProvider></EscCloseProvider>);
    expect(screen.getByText('Stopped before editing outside this project')).toBeTruthy();
    expect(screen.getByText(/Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    expect(screen.getByText(/all outside folders/i)).toBeTruthy();
    expect(screen.getByText(/specialists/i)).toBeTruthy();
    expect(screen.getByText(/resum/i)).toBeTruthy();
    expect(screen.getByText('/tmp/other/code.ts')).toBeTruthy();
    // Escape is the way back out, and answers nothing.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText(/all outside folders/i)).toBeNull());
    expect(respondToPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true });
  });

  it('gives the broader answer, Yes and No the same colours on every card', () => {
    const tones = (broader: string) => [broader, 'No', 'Yes'].map((name) => screen.getByRole('button', { name }).dataset.tone);
    renderCard(stopTool({ permissionMode: 'ask' }));
    expect(tones('Always allow')).toEqual(['always', 'no', 'yes']);
    cleanup();
    renderCard(stopTool({ toolName: 'Write', input: { file_path: '/tmp/other/code.ts' }, denyListed: false, external: true }));
    expect(tones('Allow for this session')).toEqual(['always', 'no', 'yes']);
    cleanup();
    renderCard(stopTool());
    expect(tones('Always allow')).toEqual(['always', 'no', 'yes']);
  });

  it('explains a specialist safety stop in Full Auto and never offers the outside edit grant', () => {
    renderCard(stopTool({ specialist: { childId: 'child-1', agentType: 'worker', title: 'Wanda' } }));
    expect(screen.getByText('Wanda is asking.')).toBeTruthy();
    expect(screen.getByText('Stopped before pushing code')).toBeTruthy();
    expect(screen.getByText(/Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
  });

  it('explains a specialist repeated-call stop in Full Auto', () => {
    renderCard(stopTool({ toolName: 'doom_loop', input: { repeated: 'Edit' }, denyListed: false,
      specialist: { childId: 'child-1', agentType: 'worker', title: 'Wanda' } }));
    expect(screen.getByText(/repeated itself and may be stuck in a loop/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
  });

  it('renders Always allow / No / Yes with the per-family copy, on the red card', () => {
    renderCard(stopTool());
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy();
    expect(screen.getByText('Stopped before pushing code').closest('[data-ask-danger]')).toBeTruthy();
    expect(
      screen.getByText('Full auto still stops here. This changes your published code.'),
    ).toBeTruthy();
  });

  it('in Ask mode names no Full auto stop, but is still the red card with its warning', () => {
    renderCard(stopTool({ permissionMode: 'ask' }));
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy();
    expect(screen.queryByText(/Stopped|Full auto/)).toBeNull();
    expect(screen.getByText('This changes your published code.').closest('[data-ask-danger]')).toBeTruthy();
  });

  it('says nothing about Full auto when permissionMode is absent (CC asks and old remote peers)', () => {
    renderCard(stopTool({ permissionMode: undefined }));
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.queryByText(/Stopped|Full auto/)).toBeNull();
  });

  it('Yes sends a plain allow; No asks what to do instead, and an empty box sends a plain deny', async () => {
    renderCard(stopTool());
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'allow' } });

    cleanup();
    respondToPermission.mockClear();
    renderCard(stopTool());
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(respondToPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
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
    expect(screen.getByTestId('ask-command').textContent).toContain('git push origin master');
    expect(screen.getByText(/deleting or force-pushing the branch/)).toBeTruthy();
    expect(screen.getByText(/This changes your published code\. You won't be asked again in this project\./)).toBeTruthy();
  });

  it('falls back to the generic header when the command is unclassifiable', () => {
    // Deny-listed per the engine but not matching any family copy row — the
    // footer must degrade honestly rather than invent a consequence.
    renderCard(stopTool({ input: {} }));
    expect(screen.getByText('Stopped before a risky command')).toBeTruthy();
    expect(screen.getByText('Full auto still stops here.')).toBeTruthy();
  });
});

// The always-asks list reads each command of a longer line; the stop names what it stopped,
// and a command too long to read to the end still gets one.
describe('full-auto stop for a listed command inside a longer line', () => {
  it.each([
    ['npm test\ngit push', 'Stopped before pushing code'], ['npm test&&git push origin main', 'Stopped before pushing code'],
    ['cd build;rm -rf out', 'Stopped before deleting files'], ['(cd a && rm -f x)', 'Stopped before deleting files'], ['git reset -q --hard HEAD~1', 'Stopped before undoing commits'],
  ])('%j names its family', (command, header) => {
    renderCard(stopTool({ input: { command } }));
    expect(screen.getByText(header)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
  });

  it('a command past the reading limit still stops with a card that can be read and answered', () => {
    const command = `ls ${'a '.repeat(150_000)}; git push`;
    renderCard(stopTool({ input: { command }, floorStop: 'protected-config-check' }));
    expect(screen.getByText(/^Stopped/)).toBeTruthy();
    expect(screen.getByText(/^Full auto still stops here/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });
});

// The removal-target floor (harness rm-target.ts) forces a stop no saved grant
// can skip, so the band must not offer a grant it could never honour.
describe('full-auto stop for a removal the floor always asks about', () => {
  it('shows Yes / No and no Always allow', () => {
    renderCard(stopTool({ input: { command: 'rm -rf ~' }, floorStop: 'removal' }));
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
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
    expect(screen.getByText('Full auto still stops here. This uses a file that holds passwords or keys.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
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
  // Each line claims only what the floor knows.
  it.each([
    ['removal', 'rm -rf ~', 'Always asks: this deletes a protected folder.'],
    ['removal-if-empty', 'rm -rf "$BUILD_DIR"/', 'Always asks: this could delete a protected folder if a variable in it is empty.'],
    ['removal-unknown', 'rm -rf $(pwd)', "Always asks: which folder this deletes can't be known in advance."],
    ['secret-path', 'cat ~/.ssh/id_rsa', 'Always asks: this uses a file that holds passwords or keys.'],
    ['secret-maybe', 'cat .env*', 'Always asks: this could read a file that holds passwords or keys.'],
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
    expect(screen.getByText('Always asks: this uses a file that holds passwords or keys.')).toBeTruthy();
  });

  it('Full auto names a "could" floor as a possibility', () => {
    renderCard(stopTool({ input: { command: 'cat .env*' }, floorStop: 'secret-maybe' }));
    expect(screen.getByText('Stopped at a possible secret file')).toBeTruthy();
    expect(screen.getByText('Full auto still stops here. This could read a file that holds passwords or keys.')).toBeTruthy();
  });
});

describe('an admin command is printed once', () => {
  it('the safety stop does not repeat the command the card already shows', () => {
    renderCard(stopTool({ input: { command: 'sudo apt-get update' }, floorStop: 'admin' }));
    expect(screen.getByText('Stopped before an admin command')).toBeTruthy();
    expect(document.body.textContent!.split('sudo apt-get update')).toHaveLength(2);
  });
});
