// The one place a Bash call's exit becomes `<verified sudo> -K`: once, when the
// LAST granted call exits, never with a password, never a path from PATH.
'use strict';

import { execFile } from 'child_process';
import { log } from '../../logger';
import type { RunningCalls } from './running-calls';

/**
 * No-op unless this was the last granted call. Never blocks or throws: forgetting
 * must not delay or fail the call's result.
 */
export function forgetOnCallExit(runningCalls: RunningCalls, toolCallId: string): void {
  if (!runningCalls.release(toolCallId)) return;
  runForgetK(runningCalls);
}

/** Final sweep on app quit. */
export function forgetOnQuit(runningCalls: RunningCalls): void {
  runForgetK(runningCalls);
}

function runForgetK(runningCalls: RunningCalls): void {
  const sudoPath = runningCalls.verifiedSudoPath;
  if (!sudoPath) return;  // nothing was verified
  execFile(sudoPath, ['-K'], (err) => {
    if (err) log('WARN', 'AdminPassword', 'sudo -K failed', { error: String(err) });
  });
}
