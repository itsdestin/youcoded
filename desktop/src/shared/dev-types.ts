// Request/response shapes of the Settings → Development channels (dev:*), read by the channel table, window.claude and
// the handlers in main/ipc/dev.ts.
import type { DevIssueKind } from './types';

export interface DevSummarizeArgs { kind: DevIssueKind; description: string; log?: string }
export interface DevSummaryResult {
  title: string;
  summary: string;
  flagged_strings: string[];
  /** false = nothing rewrote the text; the fields are the user's own words. */
  assisted?: boolean;
  /** Why the assistant did not run, when it did not. */
  unavailable?: string;
}

/** `summary` is optional: AI help is a separate choice. `browserOnly` = finish in the browser. */
export interface DevSubmitArgs {
  kind: 'bug' | 'feature';
  title: string;
  summary?: string;
  description: string;
  log?: string;
  label: 'bug' | 'enhancement';
  browserOnly?: boolean;
}
export type DevSubmitResult =
  | { ok: true; url: string }
  | { ok: false; needsBrowser: true; fallbackUrl: string; truncated: boolean }
  | { ok: false; error: string; fallbackUrl: string };

/** Which part of the code setup failed, so the screen can say it. */
export type DevSetupStep = 'tools' | 'download' | 'setup';
export type DevSetupWorkspaceResult = { ok: true; path: string } | { ok: false; error: string; step?: DevSetupStep };
export interface DevSetupStatus { state: 'idle' | 'running' | 'ready' | 'failed'; path?: string; error?: string; step?: DevSetupStep }
export interface DevOpenSessionInArgs { cwd: string; initialInput?: string }
