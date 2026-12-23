// @vitest-environment jsdom
// "Set up" in the model list lands on an OPEN Other agents block, which also names the programs not installed yet.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import LinkedAgentsSection from '../src/renderer/components/LinkedAgentsSection';
import { showOtherAgents } from '../src/renderer/components/linked-agents-nav';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

const bridge = () => {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    linkedAgents: { list: vi.fn().mockResolvedValue([{ id: 'opencode', name: 'OpenCode', command: 'opencode acp', enabled: false, custom: false, found: true }]) },
  };
};

describe('Other agents, reached from the model list', () => {
  it('stays folded on an ordinary visit', () => {
    bridge();
    render(<LinkedAgentsSection />);
    expect(screen.queryByText(/Also works with/)).toBeNull();
  });

  it('opens when asked for, and says what else it works with', async () => {
    bridge();
    showOtherAgents();
    render(<LinkedAgentsSection />);
    expect(await screen.findByText('Also works with Hermes, Gemini CLI, Codex, Pi once installed. Codex and Pi also need codex-acp and pi-acp.')).toBeInTheDocument();
  });
});
