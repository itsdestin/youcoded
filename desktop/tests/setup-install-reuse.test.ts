// Pressing "Log in with Claude" again while Claude Code is installing.
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ensure: vi.fn() }));
// The box stands in for the installer: no command is run and nothing is downloaded.
vi.mock('../src/main/claude-box', () => ({
  claudeBox: () => ({ ensure: h.ensure }), claudeBoxSetUp: async () => false, onClaudeBoxProgress: () => () => {},
}));
vi.mock('../src/main/analytics-service', () => ({ noteMilestone: () => {} }));
import { installClaude } from '../src/main/prerequisite-installer';

describe('setup', () => {
  it('a second Claude Code install joins the one already running', async () => {
    let finish!: () => void;
    h.ensure.mockImplementation(() => new Promise<void>((done) => { finish = done; }));
    const first = installClaude();
    const second = installClaude();
    finish();
    expect(await first).toEqual({ success: true });
    expect(await second).toEqual({ success: true });
    expect(h.ensure).toHaveBeenCalledTimes(1);
    h.ensure.mockResolvedValue(undefined);
    await installClaude(); // a finished install is not remembered
    expect(h.ensure).toHaveBeenCalledTimes(2);
  });

});
