// The tour as DATA: what the buddy says, which screen opens, what gets ringed, what "Do it
// now" does. Stops walk FORWARD through the app.

import { BACKUP_WARNING } from '../backup-warning-copy';

/** App.tsx maps these onto its own open/close state. */
export type GuideScreen =
  | 'welcome'              // the between-sessions screen, form closed
  | 'welcome-form'         // the same, with the New session form open
  | 'projects'             // the Projects screen
  | 'settings:cloud'       // Settings → Assistant settings → Cloud providers
  | 'settings:appearance'  // Settings → Appearance
  | 'settings:help';       // Settings → Help & feedback

export type GuideAction =
  | { kind: 'click-anchor'; anchor: string; label: string }
  | { kind: 'marketplace'; label: string };

export interface GuideStop {
  id: string;
  /** Plain words. */
  text: string;
  /** Said when no anchor is on screen. */
  textWhenMissing?: string;
  /** Said instead while the model setup finished on is still arriving. */
  textWhileDownloading?: string;
  /** Said instead when that download paused or failed. */
  textWhenDownloadStopped?: string;
  screen: GuideScreen;
  /** `data-guide-anchor` values, tried in order. */
  anchor?: string | string[];
  action?: GuideAction;
  pose: 'welcome' | 'inquisitive';
}

export const GUIDE_STOPS: readonly GuideStop[] = [
  {
    id: 'buddy',
    // No ring: the buddy beside the bubble is the one talking.
    text: 'Hi, I’m your buddy. I’ll show you around the app. Skip any time, and find me again under Settings, Help & feedback.',
    screen: 'welcome',
    pose: 'welcome',
  },
  {
    id: 'sessions',
    text: 'A session is one conversation with the assistant, working in one folder. Pick the folder and the model here, then start the session; each session gets its own tab along the top.',
    // Replayed with a chat already open, the form is not on screen.
    textWhenMissing: 'A session is one conversation with the assistant, working in one folder, with its own tab along the top. To start another, open All sessions beside the tabs and choose New session.',
    screen: 'welcome-form',
    anchor: 'new-session-form',
    pose: 'inquisitive',
  },
  {
    id: 'tags',
    text: 'Down here you can give a session tags, or leave yourself a note about it. Both show under All sessions, so a conversation from last month is easy to find.',
    textWhenMissing: 'Once a session is open, a tags button sits in the bar at the bottom. Tags and a note to yourself both show under All sessions, so old conversations are easy to find.',
    screen: 'welcome-form',
    anchor: 'tags-notes',
    // Offered only while the chip is on screen.
    action: { kind: 'click-anchor', anchor: 'tags-notes', label: 'Open them' },
    pose: 'inquisitive',
  },
  {
    id: 'projects',
    text: 'Any folder you keep coming back to can be a project. The assistant keeps its instructions, memories and conversations together, so you never start from zero there.',
    screen: 'projects',
    anchor: ['add-project', 'project-hero'],
    pose: 'inquisitive',
  },
  {
    id: 'files',
    text: 'Files the assistant makes show up here, and beside each conversation. Open, edit or send any of them.',
    screen: 'projects',
    anchor: ['files-tab', 'projects-empty'],
    pose: 'inquisitive',
  },
  {
    // Same words as the Permissions modes card (backup-warning-copy.ts).
    id: 'backups',
    text: BACKUP_WARNING,
    screen: 'projects',
    anchor: ['files-tab', 'projects-empty'],
    pose: 'inquisitive',
  },
  {
    id: 'models',
    text: 'The account you signed in with is what answers you, and it is already set up. If you ever want a different AI service, or one that runs free on your own computer, you add it here.',
    // Someone who chose a free local model signed into nothing, and nothing can answer yet.
    textWhileDownloading: 'The model you are downloading will answer you once it finishes. If you ever want a different AI service, or one that runs free on your own computer, you add it here.',
    textWhenDownloadStopped: 'Your model download has not finished, so that model cannot answer you yet. If you ever want a different AI service, or one that runs free on your own computer, you add it here.',
    screen: 'settings:cloud',
    anchor: 'providers',
    pose: 'inquisitive',
  },
  {
    id: 'themes',
    text: 'Make it yours: pick a theme here. Browse marketplace, just below, has more themes and plugins made by other people.',
    screen: 'settings:appearance',
    anchor: 'theme-grid',
    pose: 'inquisitive',
  },
  {
    id: 'help',
    text: 'Help, bug reports, the community and this tour all live here. That’s the tour — enjoy.',
    screen: 'settings:help',
    anchor: 'help-popup',
    pose: 'welcome',
  },
];

