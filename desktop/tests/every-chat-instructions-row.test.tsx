// @vitest-environment jsdom
// "Instructions for every chat" opens the every-chat CLAUDE.md, never another file of the Global group.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../src/renderer/platform', async (importOriginal) => ({ ...(await importOriginal<object>()), getCapabilities: () => ({ projectWrites: true }), isRemoteMode: () => false }));
vi.mock('../src/renderer/components/project-view/ProjectView', () => ({ newEveryProjectInstructions: (absolutePath: string) => ({ absolutePath }) }));
vi.mock('../src/renderer/components/project-view/ContextEditorOverlay', () => ({
  ContextEditorOverlay: ({ file }: { file: { absolutePath: string } }) => <div data-testid="editor">{file.absolutePath}</div>,
}));
import EveryChatInstructionsRow from '../src/renderer/components/assistant-settings/EveryChatInstructionsRow';

afterEach(cleanup);

describe('Instructions for every chat', () => {
  it('starts CLAUDE.md when the Global group holds only another instructions file', async () => {
    // A ~/.claude/GEMINI.md is listed with the CLAUDE.md kind.
    const groups = [{ scope: 'global', createPath: '/h/.claude/CLAUDE.md', files: [{ kind: 'claude-md', absolutePath: '/h/.claude/GEMINI.md' }] }];
    (window as any).claude = {
      folders: { list: async () => [{ path: '/h', exists: true }] },
      project: { listContext: async () => ({ ok: true, groups }) },
    };
    render(<EveryChatInstructionsRow />);
    fireEvent.click(screen.getByText('Instructions for every chat'));
    expect((await screen.findByTestId('editor')).textContent).toBe('/h/.claude/CLAUDE.md');
  });
});
