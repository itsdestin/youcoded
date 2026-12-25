// @vitest-environment jsdom
/**
 * The Always-allow WIDTH choice on a native Bash ask: one button, the choices in its
 * menu, or in the confirm behind it for a listed command. The card sends a SELECTOR, never a pattern: remembered rules outrank the
 * destructive deny-list, so a renderer naming its own pattern could grant itself anything.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

const respondToPermission = vi.fn().mockResolvedValue(true);

beforeEach(() => {
  respondToPermission.mockClear();
  (window as any).claude = { session: { respondToPermission }, remote: { broadcastAction: vi.fn() } };
});

afterEach(cleanup);

const askTool = (command: string, over: Partial<ToolCallState> = {}): ToolCallState => ({
  toolUseId: 'tool-1',
  toolName: 'Bash',
  input: { command },
  status: 'awaiting-approval',
  requestId: 'native-abc123',   // the 'native-' prefix IS the native discriminator
  denyListed: false,
  ...over,
} as ToolCallState);

function renderAsk(command: string, over: Partial<ToolCallState> = {}) {
  return render(<ChatProvider><ToolCard tool={askTool(command, over)} sessionId="s1" /></ChatProvider>);
}
const alwaysAllowButton = () => screen.queryByRole('button', { name: 'Always allow' });
const openConfirm = () => fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
const commit = () => fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));

describe('grant width — what the card sends', () => {
  it('sends grantScope "exact" when the narrow option is chosen (listed first)', async () => {
    renderAsk('npm run build');
    openConfirm();
    expect(respondToPermission).not.toHaveBeenCalled();
    const kinds = screen.getAllByRole('menuitem');
    expect(kinds[0].textContent).toMatch(/^Always, this command/);
    fireEvent.click(kinds[0]);
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toMatchObject({ grantScope: 'exact' });
  });

  it('sends grantScope "wide" when the wider option is picked', async () => {
    renderAsk('npm run build');
    openConfirm();
    fireEvent.click(screen.getByText('Always, any npm run command'));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toMatchObject({ grantScope: 'wide' });
  });

  it('sends "wide" with no chooser at all when the named grant is the only option', async () => {
    // A push offers one option — its exact rung would say the same thing.
    renderAsk('git push origin feat/x', { denyListed: true });
    openConfirm();
    expect(screen.queryByRole('radio')).toBeNull();
    commit();
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toMatchObject({ grantScope: 'wide' });
  });

  it('never sends a pattern — only the selector and the native marker', async () => {
    renderAsk('git push origin feat/x', { denyListed: true });
    openConfirm();
    commit();
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    const [, decision] = respondToPermission.mock.calls[0];
    expect(JSON.stringify(decision)).not.toContain('git push*');
  });
});

describe('grant width — what the card shows', () => {
  it('names the grant in the heading when the only option is a named one', () => {
    renderAsk('git push origin feat/x', { denyListed: true });
    openConfirm();
    // NOT "this exact command" — that sentence is false for a branch grant.
    expect(screen.getByText(/Always allow pushing to feat\/x/)).toBeTruthy();
    expect(screen.queryByText(/exact command/)).toBeNull();
  });

  it('lists both kinds, and sends nothing, when there are two to choose between', () => {
    renderAsk('npm run build');
    openConfirm();
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    expect(respondToPermission).not.toHaveBeenCalled();
  });

  it('states what a named grant will NOT cover', () => {
    renderAsk('git push origin feat/x', { denyListed: true });
    openConfirm();
    expect(screen.getByText(/deleting or force-pushing the branch/)).toBeTruthy();
  });

  it('shows under each kind the words it will remember', () => {
    renderAsk('npm run build');
    openConfirm();
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Always, this commandnpm run build', 'Always, any npm run commandnpm run …']);
  });

  it('does not warn about deleting files on a command that is not deny-listed', () => {
    // The shipped consequence line is gated on denyListed. Showing "may delete
    // files or change published code" over `npm run build` would be a misleading
    // error message in a different costume.
    renderAsk('npm run build');
    openConfirm();
    expect(screen.queryByText(/delete files|permanently removes/)).toBeNull();
  });

  it('still warns on a deny-listed command', () => {
    renderAsk('rm -rf build', { denyListed: true });
    openConfirm();
    expect(screen.getByText(/This permanently removes files\. You won't be asked again/)).toBeTruthy();
  });
});

describe('grant width — when nothing may be granted', () => {
  it('offers no Always allow at all, and says why', () => {
    renderAsk('git push', { denyListed: true });
    expect(alwaysAllowButton()).toBeNull();
    expect(screen.getByText(/whichever branch is checked out/)).toBeTruthy();
    // Yes/No still work — the ask is answerable, just not memorable.
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
  });

  it('keeps the button for a command that merely cannot be widened', () => {
    renderAsk('rm -rf build', { denyListed: true });
    expect(alwaysAllowButton()).toBeTruthy();
  });
});

// What Claude Code sends with a PermissionRequest.
const ccRule = (command: string) => ({ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: command }], behavior: 'allow', destination: 'localSettings' });

describe('grant width — surfaces that must not change', () => {
  it('a CC-path ask sends no grantScope and shows no chooser', async () => {
    render(
      <ChatProvider>
        <ToolCard
          tool={{
            toolUseId: 't', toolName: 'Bash', input: { command: 'npm run build' },
            status: 'awaiting-approval', requestId: 'hook-1',
            permissionSuggestions: [ccRule('npm run build:*')],
          } as unknown as ToolCallState}
          sessionId="s1"
        />
      </ChatProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).not.toHaveProperty('grantScope');
  });

  // Claude Code keeps its own rules, so its card is unchanged though native chats stop
  // honouring a saved bare shell.
  it.each(['bash', 'sudo bash', 'python3'])('a CC-path ask for %s keeps Claude Code\'s own Always allow, with no note', async (command) => {
    render(
      <ChatProvider>
        <ToolCard tool={{ toolUseId: 't', toolName: 'Bash', input: { command }, status: 'awaiting-approval', requestId: 'hook-1', permissionSuggestions: [ccRule(command)] } as unknown as ToolCallState} sessionId="s1" />
      </ChatProvider>,
    );
    expect(screen.queryByText(/Nothing to remember here/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    if (command.startsWith('sudo ')) {
      // An admin command is confirmed first, whoever keeps the rule.
      expect(respondToPermission).not.toHaveBeenCalled();
      expect(screen.getByText(/full control of your computer/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    }
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect(respondToPermission.mock.calls[0][1]).toEqual({ decision: { behavior: 'allow' }, updatedPermissions: [ccRule(command)] });
  });

  it('a native NON-Bash ask is untouched — no options, no note, button intact', () => {
    render(
      <ChatProvider>
        <ToolCard
          tool={{
            toolUseId: 't', toolName: 'Write', input: { file_path: 'src/a.ts', content: 'x' },
            status: 'awaiting-approval', requestId: 'native-1', denyListed: false,
          } as ToolCallState}
          sessionId="s1"
        />
      </ChatProvider>,
    );
    expect(alwaysAllowButton()).toBeTruthy();
    expect(screen.queryByText(/whichever branch/)).toBeNull();
  });
});

// Card #66(k): under PowerShell a saved "this website only" rule never applies, so the card must not offer it.
describe('a download when commands run through PowerShell', () => {
  const site = 'Always, downloads from example.com only';
  it('offers the website choice elsewhere', () => {
    renderAsk('curl -o a.zip https://example.com/a.zip', { chainsHonoured: true });
    openConfirm();
    expect(screen.getByText(site)).toBeTruthy();
  });
  it('offers only the exact command under PowerShell', () => {
    renderAsk('curl -o a.zip https://example.com/a.zip', { chainsHonoured: false });
    expect(screen.getByText(/Always allow covers this exact command/)).toBeTruthy();
    openConfirm();
    expect(screen.queryByRole('menuitem')).toBeNull();
    expect(screen.queryByText(site)).toBeNull();
    expect(respondToPermission.mock.calls[0][1]).toMatchObject({ grantScope: 'exact' });
  });
});
