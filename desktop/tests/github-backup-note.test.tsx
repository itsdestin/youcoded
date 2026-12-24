// @vitest-environment jsdom
// "Your GitHub backup stays" is said only about a project that has one.
import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoveProjectDialog } from '../src/renderer/components/project-view/RemoveProjectDialog';

afterEach(cleanup);
const show = (githubUrl: string | null) => render(<RemoveProjectDialog name="notes" kind="synced" githubUrl={githubUrl} onConfirm={() => {}} onCancel={() => {}} />);

describe('the GitHub backup note when removing a project', () => {
  it('is shown for a project with a GitHub page only', () => {
    show(null);
    expect(screen.queryByText('Your GitHub backup stays')).toBeNull();
    cleanup();
    show('https://github.com/x/y');
    expect(screen.getByText('Your GitHub backup stays')).toBeTruthy();
  });
});
