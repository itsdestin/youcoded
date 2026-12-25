// @vitest-environment jsdom
// With no every-project instructions yet, the Global group offers to write them, as the project group does.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ContextTab } from '../src/renderer/components/project-view/tabs/ContextTab';

afterEach(cleanup);

describe('ContextTab, no global instructions', () => {
  it('offers Add instructions at the path the computer named', () => {
    const add = vi.fn();
    render(<ContextTab groups={[{ scope: 'global', files: [], createPath: '/h/.claude/CLAUDE.md' }]}
      onEditFile={() => {}} onOpenInfo={() => {}} onAddGlobalInstructions={add} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add instructions' }));
    expect(add).toHaveBeenCalledWith('/h/.claude/CLAUDE.md');
  });

  it('offers nothing where files cannot be saved', () => {
    render(<ContextTab groups={[{ scope: 'global', files: [], createPath: '/h/.claude/CLAUDE.md' }]}
      onEditFile={() => {}} onOpenInfo={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Add instructions' })).toBeNull();
    expect(screen.getByText('None found')).toBeTruthy();
  });
});
