// @vitest-environment jsdom
// An empty "Project instructions" group offers to write them, where files can be saved.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContextTab } from '../src/renderer/components/project-view/tabs/ContextTab';
import { newProjectInstructions } from '../src/renderer/components/project-view/ProjectView';

afterEach(cleanup);
const groups = [{ scope: 'global' as const, files: [] }, { scope: 'project' as const, files: [] }, { scope: 'memory' as const, files: [] }];
const tab = (onAdd?: () => void) => render(<ContextTab groups={groups} onEditFile={() => {}} onOpenInfo={() => {}} onAddInstructions={onAdd} />);

describe('Instructions & memories on a new project', () => {
  it('has one button, on Project instructions', () => {
    const onAdd = vi.fn();
    tab(onAdd);
    fireEvent.click(screen.getByRole('button', { name: 'Add instructions' }));
    expect(onAdd).toHaveBeenCalledOnce();
    expect(screen.getAllByText('None found')).toHaveLength(2);
  });
  it('offers nothing where files cannot be saved', () => {
    tab(undefined);
    expect(screen.queryByRole('button', { name: 'Add instructions' })).toBeNull();
  });
  it('names the project’s own CLAUDE.md', () => {
    expect(newProjectInstructions('/home/a/Biology 201/').absolutePath).toBe('/home/a/Biology 201/CLAUDE.md');
  });
});
