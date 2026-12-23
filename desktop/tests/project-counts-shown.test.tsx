// @vitest-environment jsdom
// The counts a person reads on the project switcher row and the project heading.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSwitcher } from '../src/renderer/components/project-view/ProjectSwitcher';

afterEach(cleanup);

const row = (extra: object) => ({
  id: '/p/x', name: 'x', path: '/p/x', lastIndexed: '', lastSession: null, contentTypes: [], stats: { artifactCount: 0 }, ...extra,
});
const text = (p: object) => {
  const r = render(<ProjectSwitcher projects={[p as any]} activeId="/p/x" onSelect={vi.fn()} onClose={vi.fn()} onAddProject={vi.fn()} syncStatus={null} />);
  return (document.body.querySelector('[data-counts]') ?? r.container).textContent ?? '';
};

describe('project switcher counts', () => {
  it('says no file number for a folder it does not count', () => {
    expect(text(row({ filesUncounted: true, conversationCount: 2 }))).toBe('2 chats');
  });
  it('shows the imported chats', () => {
    expect(text(row({ fileCount: 123, conversationCount: 0, importedChatCount: 121 }))).toBe('123 files · 121 imported chats');
  });
  it('keeps both when there are chats of its own', () => {
    expect(text(row({ fileCount: 3, conversationCount: 1, importedChatCount: 1 }))).toBe('3 files · 1 chat · 1 imported chat');
  });
});
