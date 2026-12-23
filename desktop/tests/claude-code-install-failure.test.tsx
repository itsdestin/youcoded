// @vitest-environment jsdom
// A failed "Install Claude Code" in Settings says so plainly, keeps the installer's own words under Details and
// offers Try again. Offline, the installer is not run at all.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const online = vi.hoisted(() => vi.fn(async () => true));
const installClaude = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('../src/main/network-check', () => ({ checkInternet: online }));
vi.mock('../src/main/prerequisite-installer', () => ({ installClaude, nodeRefusal: vi.fn(async () => null) }));
vi.mock('../src/main/claude-sign-in', () => ({ claudeSignIn: {} }));

import { claudeCodeChannels } from '../src/main/ipc/claude-code';
import { ClaudeCodeBlock } from '../src/renderer/components/ModelProviderBlocks';
import { IPC } from '../src/shared/backend-contract';

afterEach(cleanup);
const install = () => claudeCodeChannels.find((c) => c.name === IPC.CLAUDE_CODE_INSTALL)!.handler(undefined as never, {} as never);

describe('installing Claude Code from Settings', () => {
  it('offline, says so without running the installer', async () => {
    online.mockResolvedValueOnce(false);
    expect(await install()).toEqual({ success: false, offline: true, error: 'No internet connection. Connect, then try again.' });
    expect(installClaude).not.toHaveBeenCalled();
  });

  async function pressInstall(answer: object) {
    const call = vi.fn().mockResolvedValue(answer);
    (window as any).claude = {
      claudeCode: { status: vi.fn(async () => ({ state: 'not-installed' })), install: call },
      on: { statusData: () => () => {} }, off: () => {}, shell: {},
    };
    render(<ClaudeCodeBlock onCloseParent={() => {}} />);
    const button = await screen.findByRole('button', { name: 'Install Claude Code' });
    await act(async () => { fireEvent.click(button); });
    return call;
  }

  it('keeps the shell command out of the headline and offers Try again', async () => {
    const call = await pressInstall({ success: false, error: 'Error: Command failed: bash -c set -o pipefail; curl …' });
    expect(screen.getByRole('alert').textContent).toContain("Claude Code couldn't be installed.");
    expect(screen.queryByText(/pipefail/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /details/i }));
    expect(screen.getByText(/pipefail/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Install Claude Code' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('offline, the sentence is the headline', async () => {
    await pressInstall({ success: false, offline: true, error: 'No internet connection. Connect, then try again.' });
    expect(screen.getByRole('alert').textContent).toContain('No internet connection. Connect, then try again.');
  });
});
