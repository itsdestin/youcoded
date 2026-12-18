// @vitest-environment jsdom
// A file card for a file OUTSIDE the chat's folder (owner's dev window, 2026-12-18: "Reading a file · README.md" in a "No folder" chat).
// Its folder line read "home/destin/youcoded-dev/youcoded/" (no leading slash, as if inside the project) and its picture square was
// blank. Same card for every kind of chat (Claude Code, built-in, Antigravity), so the tool here is a plain Read.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactRecord } from '../src/shared/artifacts/types';
import type { ToolCallState } from '../src/shared/types';

(globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IntersectionObserver = class {
  constructor(private cb: (e: Array<{ isIntersecting: boolean }>) => void) {}
  observe() { this.cb([{ isIntersecting: true }]); }
  disconnect() {}
};

const CWD = '/home/u/.config/youcoded/No folder';
const FILE = '/home/u/youcoded-dev/youcoded/README.md';
const outside: ArtifactRecord = {
  id: 'art_1', path: 'README.md', kind: 'external', absolutePath: FILE, lastModified: '2026-12-18T08:56:19.504Z', status: 'active',
  versions: [], comments: [], tags: [],
} as unknown as ArtifactRecord;

afterEach(() => { cleanup(); delete (window as any).claude; });

async function drawRead(get: (root: string, id: string) => Promise<unknown>) {
  (window as any).claude = { artifacts: { get: vi.fn(get) }, session: { respondToPermission: vi.fn() }, remote: { broadcastAction: vi.fn() } };
  const tool = { toolUseId: 't1', toolName: 'Read', input: { file_path: FILE }, status: 'complete', response: '1\t# YouCoded\n' } as unknown as ToolCallState;
  const state = { ...initialArtifactState, sessionArtifacts: { s: [outside] }, sessionCwd: { s: CWD } };
  render(<ChatProvider><ArtifactProvider value={{ state, dispatch: () => {} }}><ToolCard tool={tool} sessionId="s" /></ArtifactProvider></ChatProvider>);
  fireEvent.click(screen.getByTestId('tool-card-chevron'));
  await act(async () => { await Promise.resolve(); });
  return (window as any).claude.artifacts.get as ReturnType<typeof vi.fn>;
}

describe('a file card for a file outside the chat folder', () => {
  it('shows its folder as the absolute place it is, with the leading slash', async () => {
    await drawRead(async () => ({ ok: true, content: '# YouCoded' }));
    expect(screen.getByText('/home/u/youcoded-dev/youcoded/')).toBeInTheDocument();
  });

  it('asks for the picture where the record is kept, the chat folder', async () => {
    const get = await drawRead(async () => ({ ok: true, content: '# YouCoded' }));
    expect(get).toHaveBeenCalledWith(CWD, 'art_1');
  });

  it('a read that finds nothing leaves the letters, never an empty square', async () => {
    await drawRead(async () => ({ ok: true, content: null, orphan: true }));
    expect(screen.getByText('MD')).toBeInTheDocument();
  });
});

describe('a Read heading', () => {
  it('names the lines read: offset 1 and limit 300 are lines 1-300', () => {
    const tool = { toolUseId: 't2', toolName: 'Read', input: { file_path: '/p/a.md', offset: 1, limit: 300 }, status: 'complete' } as unknown as ToolCallState;
    const { container } = render(<ChatProvider><ToolCard tool={tool} sessionId="s" /></ChatProvider>);
    expect(container.textContent).toContain('a.md lines 1-300');
  });
});
