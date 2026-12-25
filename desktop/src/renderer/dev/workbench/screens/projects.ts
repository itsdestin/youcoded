// Projects: the three tabs and every overlay they open.
import type { ScreenEntry } from './types';

const ADD_PROJECT = { top: 'dialog "Add a project"', replaces: true, why: 'Import chats was opened from Add a project, so Escape goes back to it' };
const pr = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['projects', ...tags] });

export const PROJECTS: readonly ScreenEntry[] = [
  { ...pr('projects/files', 'view'), sameAs: { name: 'projects', why: 'Projects opens on its Files tab' } },
  { ...pr('projects#phone-place', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' } },
  { ...pr('projects#phone-raised', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: ['Show games and pinned pages'], escapeStepsBack: 'Back or Escape lowers the tab bar first; the screen stays' },
  pr('projects/files/filter', 'popover'),
  { ...pr('projects/files#description-edit', 'view'), open: [{ do: 'click', target: { role: 'button', labelStarts: '“The desktop and Android app' } }], escapeStepsBack: 'Escape cancels the description edit, not Projects' },
  { ...pr('projects#list-failed', 'view', 'error-state'), params: { fail: 'artifacts.listProjectsIndex' }, mark: 'projects' },
  pr('projects/conversations', 'view'),
  { ...pr('projects/conversations#load-failed', 'view', 'error-state'), params: { fail: 'project.listConversations' } },
  { ...pr('projects/context#load-failed', 'view', 'error-state'), params: { fail: 'project.listContext' } },
  pr('projects/conversations/preview', 'dialog'),
  pr('projects/context', 'view'),
  pr('projects/context/editor', 'dialog'),
  pr('projects/context/how', 'dialog'),
  pr('projects/switcher', 'dialog'),
  // The pointer moves the highlight off the project you are in.
  { ...pr('projects/switcher#many', 'dialog'), params: { projects: 'many' } },
  // Pointer, not arrow keys: CSS :hover beside the highlight state once lit two rows.
  { ...pr('projects/switcher#pointed', 'dialog'), open: [{ do: 'hover', target: { role: 'button', label: 'recipes, Sync stopped' } }] },
  { ...pr('projects/files#not-synced', 'view'), open: ['youcoded', 'wecoded-marketplace, Not synced'] },
  pr('projects/remove', 'dialog'),
  pr('projects/remove/synced', 'dialog'),
  { ...pr('projects/remove/missing', 'dialog'), params: { projects: 'many' } },
  pr('projects/add', 'dialog'),
  pr('projects/turn-on-sync', 'dialog'),
  // Chat import, one entry per state (`?chatImport=` in mock/files.ts).
  { ...pr('projects/add#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, mark: 'projects/add' },
  { ...pr('projects/import-chats', 'dialog'), escapeShows: ADD_PROJECT },
  { ...pr('projects/import-chats#wrong-file', 'dialog', 'error-state'), params: { chatImport: 'wrong' }, open: ['Choose the .zip file'], escapeShows: ADD_PROJECT },
  { ...pr('projects/import-chats#found', 'dialog'), params: { chatImport: 'found' }, open: ['Choose the .zip file'], escapeShows: ADD_PROJECT },
  { ...pr('projects/import-chats#importing', 'dialog'), params: { chatImport: 'importing' }, open: ['Choose the .zip file', 'Import 412 chats'], escapeStepsBack: 'an import that is running is not closed by Escape' },
  { ...pr('projects/import-chats#done', 'dialog'), params: { chatImport: 'found' }, open: ['Choose the .zip file', 'Import 412 chats'] },
  pr('projects/files/folder/docs', 'view'),
  { ...pr('projects/files/folder/Locked', 'view', 'error-state'), params: { filesLocked: '1' } },
];
