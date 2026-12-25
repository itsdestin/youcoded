export type FirstRunStep =
  | 'DETECT_PREREQUISITES'
  | 'INSTALL_PREREQUISITES'
  | 'AUTHENTICATE'
  | 'LAUNCH_WIZARD'
  | 'COMPLETE';

type PrerequisiteStatus = 'waiting' | 'checking' | 'installing' | 'installed' | 'failed' | 'skipped';

export interface PrerequisiteState {
  name: string;
  displayName: string;
  status: PrerequisiteStatus;
  version?: string;
  error?: string;
}

export interface FirstRunState {
  currentStep: FirstRunStep;
  prerequisites: PrerequisiteState[];
  overallProgress: number; // 0-100
  statusMessage: string;
  /** Auth mode in progress. 'oauth' is Claude's: main and the Android bridge write the literal. 'antigravity' = Google sign-in
   *  open or setup finished on it; 'local' = run-a-model-here setup (no account, no browser). */
  authMode: 'none' | 'oauth' | 'apikey' | 'chatgpt' | 'openrouter' | 'antigravity' | 'local';
  /** Whether auth completed successfully */
  authComplete: boolean;
  /** Git would not install and the person went on without it: no later run of this setup tries again. */
  gitSkipped?: boolean;
  /** Setup reopened on a finished install (its sign-in stopped working): no new-user tour afterwards. */
  reopened?: boolean;
  /** What is known to have stopped setup, for the card's headline. */
  stopReason?: 'offline' | 'disk';
  /** The provider setup finished on ('local', a model app's or API key's provider id); becomes the new-session default. */
  setupProvider?: string;
  /** iPhone: progress of Claude Code's first install in the box. `ratio` 0-1 is measured only while downloading. */
  claudeInstall?: { stage: 'ready' | 'tools' | 'download'; ratio?: number; /** The download's size in MB, when known. */ mb?: number; /** While the box's tools (git, Python…) install: packages done, and how many there are. */ toolsDone?: number; toolsTotal?: number };
  /** Error from the most recent failed step */
  lastError?: string;
  /** `lastError` is the app's own "no internet" verdict (its check failed twice), shown amber, not as a failure. */
  lastErrorOffline?: boolean;
}

export const INITIAL_PREREQUISITES: PrerequisiteState[] = [
  { name: 'node', displayName: 'Node.js', status: 'waiting' },
  { name: 'git', displayName: 'Git', status: 'waiting' },
  { name: 'claude', displayName: 'Claude Code', status: 'waiting' },
  { name: 'auth', displayName: 'Sign in', status: 'waiting' },
];

// Shapes of the first-run:* answers, read by the channel table, preload and the strip above the message box.

/** The key services "Use an API key" accepts. */
export type NativeKeyService = 'anthropic' | 'openai' | 'google' | 'openrouter';

/** What the band above the message box shows about the download setup finished on. */
export interface SetupDownloadStatus {
  /** 'finishing': the model is here, the runner is still installing. */
  state: 'downloading' | 'finishing' | 'stopped' | 'done';
  modelLabel: string;
  percent: number;
  minutesLeft: number | null;
  /** Why it stopped, when this launch saw it happen. */
  problem?: string;
  /** The model is downloaded; the runner is what failed. */
  runnerFailed?: boolean;
  /** The running download, so the band can offer Pause. */
  downloadId?: string;
  /** Its model (also on a stopped download), so Cancel can delete what has arrived. */
  modelId?: string;
}
