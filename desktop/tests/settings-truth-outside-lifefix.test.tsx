// @vitest-environment jsdom
// First run, Other agents and Remote access say what is true on this computer.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, act, renderHook } from '@testing-library/react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignInChoices } from '../src/renderer/components/first-run/SignInChoices';
import LinkedAgentsSection from '../src/renderer/components/LinkedAgentsSection';
import { useRemoteAccess } from '../src/renderer/components/use-remote-access';
import { LinkedAgents } from '../src/main/acp/linked-agents';
import { NativeHome } from '../src/main/native-home';
import { listContext } from '../src/main/project-context';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('first run', () => {
  it('says Gemini on the Antigravity choice', () => {
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES };
    render(<SignInChoices chatGpt antigravity="signed-out" antigravityInstallHere onPick={() => {}} />);
    fireEvent.click(screen.getByText('A plan you already pay for'));
    expect(screen.getByText('Uses your Gemini plan.')).toBeInTheDocument();
  });
});

describe('a program that is here without its connector', () => {
  it('is listed by the host with what to get', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-needs-'));
    try {
      const store = new LinkedAgents(new NativeHome(root), async (c) => (c === 'codex' ? '/bin/codex' : null));
      expect(await store.list()).toMatchObject([{ id: 'codex', found: false, needs: { piece: 'codex-acp', url: 'https://github.com/agentclientprotocol/codex-acp' } }]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('opens Other agents by itself and links to it', async () => {
    const openExternal = vi.fn(async () => {});
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: { openExternal },
      linkedAgents: { list: async () => [{ id: 'codex', name: 'Codex', command: 'codex-acp', enabled: false, custom: false, found: false, needs: { piece: 'codex-acp', url: 'https://x.test/codex-acp' } }] },
    };
    render(<LinkedAgentsSection />);
    expect(await screen.findByText(/Needs one more piece/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get it' }));
    expect(openExternal).toHaveBeenCalledWith('https://x.test/codex-acp');
  });
});

describe('the remote access window left open', () => {
  it('lists a device when it connects', async () => {
    let push: (s: unknown) => void = () => {};
    const list = vi.fn(async () => [{ id: 'p', name: 'Phone', online: true, createdAt: 1, lastSeenAt: 1 }]);
    (window as any).claude = { remote: { onStatus: (cb: (s: unknown) => void) => { push = cb; return () => {}; }, devices: { list } } };
    const { result } = renderHook(() => useRemoteAccess(false));
    await act(async () => { push({ state: 'listening', port: 9900, clientCount: 1 }); });
    expect(result.current.clients.map((c) => c.name)).toEqual(['Phone']);
  });
});

describe('the every-chat file among other every-project files', () => {
  it('can still be created when only a rule exists', async () => {
    const home = os.homedir();
    const rules = path.join(home, '.claude', 'rules');
    const made = path.join(rules, `lifefix-${process.pid}.md`);
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(made, 'a rule\n');
    try {
      const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-ctx-'));
      const global = (await listContext(proj)).find((g) => g.scope === 'global')!;
      const has = global.files.some((f) => f.absolutePath === path.join(home, '.claude', 'CLAUDE.md'));
      expect(!!global.createPath).toBe(!has);
      fs.rmSync(proj, { recursive: true, force: true });
    } finally { fs.rmSync(made, { force: true }); }
  });
});
