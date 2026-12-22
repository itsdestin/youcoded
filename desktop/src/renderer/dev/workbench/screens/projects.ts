// Projects: the three tabs and every overlay they open.
import type { ScreenEntry } from './types';

const pr = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['projects', ...tags] });

export const PROJECTS: readonly ScreenEntry[] = [
  { ...pr('projects/files', 'view'), sameAs: { name: 'projects', why: 'Projects opens on its Files tab' } },
  { ...pr('projects#phone-place', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' } },
  { ...pr('projects#phone-raised', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: ['Show games and pinned pages'], newIn: 'after' as const, escapeStepsBack: 'Back or Escape lowers the tab bar first; the screen stays' },
  pr('projects/files/filter', 'popover'),
  { ...pr('projects/files#description-edit', 'view'), open: [{ do: 'click', target: { role: 'button', labelStarts: '“The desktop and Android app' } }] },
  { ...pr('projects#list-failed', 'view', 'error-state'), params: { fail: 'artifacts.listProjectsIndex' }, newIn: 'after' as const, mark: 'projects' },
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
  pr('projects/files/folder/docs', 'view'),
  { ...pr('projects/files/folder/Locked', 'view', 'error-state'), params: { filesLocked: '1' } },
];
