// @vitest-environment jsdom
// A paired phone or browser cannot make assistants (device table: own-assistants), so no button there may offer to.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../src/renderer/hooks/useOpenFilepath', () => ({ useOpenFilepath: () => vi.fn() }));
vi.mock('../src/renderer/components/PermissionsSection', () => ({ default: () => null }));
vi.mock('../src/renderer/components/assistant-settings/SkipPermissionsSection', () => ({ default: () => null }));
vi.mock('../src/renderer/components/assistant-settings/SessionMessagesSection', () => ({ default: () => null }));

import SessionContextPopup from '../src/renderer/components/SessionContextPopup';
import { PAGES } from '../src/renderer/components/assistant-settings/pages';
import { setConnectionMode } from '../src/renderer/platform';
import type { SessionContext } from '../src/shared/types';

(window as any).claude = { native: { supported: true }, project: { readContextFile: vi.fn(async () => ({ ok: true, content: '' })) } };
afterEach(() => { cleanup(); setConnectionMode('local'); });

const context = { assembledBy: 'youcoded', skills: [], tools: ['Read'], contextWindowTokens: 200_000 } as unknown as SessionContext;
const popup = () => {
  render(<SessionContextPopup open onClose={() => {}} sessionId="s1" context={context} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Global context' }));
};
const permissions = () => render(<>{PAGES.find((p) => p.id === 'permissions')!.render({ goTo: () => {} } as any)}</>);

describe('ways to make an assistant', () => {
  it('are offered on the computer', () => {
    popup();
    expect(screen.getByRole('button', { name: 'Make your own assistant' })).toBeInTheDocument();
    cleanup();
    permissions();
    expect(screen.getByText('Turn tools off')).toBeInTheDocument();
  });

  it('are not offered on a paired screen', () => {
    setConnectionMode('remote');
    popup();
    expect(screen.queryByRole('button', { name: 'Make your own assistant' })).toBeNull();
    cleanup();
    permissions();
    expect(screen.queryByText('Turn tools off')).toBeNull();
  });
});
