// @vitest-environment jsdom
// Add a project lists the folders chats have run in, so they need not be hunted down.
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AddProjectModal from '../src/renderer/components/project-view/AddProjectModal';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

const chat = (projectPath: string, lastModified: number, extra: object = {}) => ({ sessionId: `${projectPath}${lastModified}`, projectPath, lastModified, ...extra });

describe('Add a project: folders you have worked in', () => {
  it('lists each existing folder once, newest first, without ones already listed, and adds it on a click', async () => {
    const add = vi.fn(async () => ({}));
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES,
      syncSpaces: { status: async () => ({ enabled: true }) },
      folders: { add, list: async () => [{ path: '/home/me', nickname: 'Home' }] },
      session: { browse: async () => [
        chat('/home/me/recipe-site', 5), chat('/home/me/recipe-site', 9), chat('/home/me/thesis', 7),
        chat('/home/me', 8), chat('/gone', 10, { missingProject: true }),
        // The app's own empty folder behind "No folder" chats.
        chat('/home/me/.config/youcoded/No folder', 11),
      ] },
    };
    const onAdded = vi.fn();
    render(<AddProjectModal onClose={() => {}} onAdded={onAdded} />);
    await screen.findByText('Folders you have worked in');
    const names = screen.getAllByRole('button', { name: /^Add / }).map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Add recipe-site', 'Add thesis']);
    fireEvent.click(screen.getByRole('button', { name: 'Add recipe-site' }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('/home/me/recipe-site'));
    expect(add).toHaveBeenCalledWith('/home/me/recipe-site');
  });

  it('does not read every past chat where the list is not offered', async () => {
    const browse = vi.fn(async () => []);
    (window as any).claude = {
      capabilities: { ...DESKTOP_WINDOW_CAPABILITIES, pickHostFiles: false },
      syncSpaces: { status: async () => ({ enabled: true }) },
      folders: { list: async () => [] },
      session: { browse },
    };
    render(<AddProjectModal onClose={() => {}} onAdded={() => {}} />);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(browse).not.toHaveBeenCalled();
  });
});
