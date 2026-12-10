// Projects: the three tabs and every overlay they open.
import type { ScreenEntry } from './types';

const pr = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['projects', ...tags] });

export const PROJECTS: readonly ScreenEntry[] = [
  { ...pr('projects/files', 'view'), sameAs: { name: 'projects', why: 'Projects opens on its Files tab' } },
  // Phone places design round (2026-12-10): the four candidate ways around Projects on a phone (placeNav, workbench-mode.ts).
  { ...pr('projects#place-a', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android', placeNav: 'a' } },
  { ...pr('projects#place-b', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android', placeNav: 'b' } },
  { ...pr('projects#place-c', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android', placeNav: 'c' } },
  { ...pr('projects#place-d', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android', placeNav: 'd' } },
  pr('projects/files/filter', 'popover'),
  // The hero's description being written (close-session-4: the box keeps the card's margins).
  { ...pr('projects/files#description-edit', 'view'), open: [{ do: 'click', target: { role: 'button', labelStarts: '“The desktop and Android app' } }] },
  // Card #134 round 4: the project list itself refused (the Before is the old bare "Select a project" line).
  { ...pr('projects#list-failed', 'view', 'error-state'), params: { fail: 'artifacts.listProjectsIndex' }, newIn: 'after' as const, mark: 'projects' },
  pr('projects/conversations', 'view'),
  // Card #134 batch 2: the project's conversations / context lists refused.
  { ...pr('projects/conversations#load-failed', 'view', 'error-state'), params: { fail: 'project.listConversations' } },
  { ...pr('projects/context#load-failed', 'view', 'error-state'), params: { fail: 'project.listContext' } },
  pr('projects/conversations/preview', 'dialog'),
  pr('projects/context', 'view'),
  pr('projects/context/editor', 'dialog'),
  pr('projects/context/how', 'dialog'),
  pr('projects/switcher', 'dialog'),
  // Project switcher redesign (backlog row 10): a long list with a missing folder; the
  // highlight moved off the project you are in by the pointer (it rests there otherwise).
  { ...pr('projects/switcher#many', 'dialog'), params: { projects: 'many' } },
  // The pointer on another row: the highlight (and its bin) moves there off the project you
  // are in. (Round 3 first used arrow keys here: a pointer trip showed two rows lit — a real
  // bug, CSS :hover beside the highlight state, fixed in ProjectSwitcher.)
  { ...pr('projects/switcher#pointed', 'dialog'), open: [{ do: 'hover', target: { role: 'button', label: 'recipes, Sync stopped' } }] },
  // A project that doesn't sync, open in the hero: its sync pill reads "Not synced" (P2Q-1).
  { ...pr('projects/files#not-synced', 'view'), open: ['youcoded', 'wecoded-marketplace, Not synced'] },
  // The Remove confirm, one per wording: a plain folder, a synced project, a missing folder.
  pr('projects/remove', 'dialog'),
  pr('projects/remove/synced', 'dialog'),
  { ...pr('projects/remove/missing', 'dialog'), params: { projects: 'many' } },
  pr('projects/add', 'dialog'),
  // The hero's "Turn on sync" consent modal — shared with `projects/add`'s own
  // move step (AddProjectModal), reached only by clicking through there.
  pr('projects/turn-on-sync', 'dialog'),
  pr('projects/files/folder/docs', 'view'),
  { ...pr('projects/files/folder/Locked', 'view', 'error-state'), params: { filesLocked: '1' } },
];
