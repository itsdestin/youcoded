import type { FirstRunState, PrerequisiteState } from '../../../shared/first-run-types';
import { deviceNoun } from '../../platform';

// On a Mac, Apple's developer-tools window must be answered before setup continues.
const MAC_GIT_LINE = 'If macOS asks to install developer tools, click Install. It can take a few minutes.';

// No tool names until one fails.
const INSTALL_LINE = 'Setting up the tools your assistant needs. This can take a few minutes.';

function onMac(): boolean {
  return typeof navigator !== 'undefined' && /^Mac/.test(navigator.platform);
}

function activePrerequisite(prereqs: PrerequisiteState[]): PrerequisiteState | undefined {
  return prereqs.find(
    (p) => p.status === 'installing' || p.status === 'checking',
  );
}

/**
 * Whether the stopped card offers Try again: always for a failed prerequisite; otherwise only
 * when there is no other way forward (on the sign-in step the buttons are right there).
 */
function canRetry(state: FirstRunState): boolean {
  if (state.prerequisites.some((p) => p.status === 'failed')) return true;
  return state.currentStep !== 'AUTHENTICATE';
}

export function isStopped(state: FirstRunState): boolean {
  return !!state.lastError && canRetry(state);
}

/** The heading is empty while stopped: the stopped card has its own. */
export function describeStep(state: FirstRunState, isMac: boolean = onMac()): { heading: string; line: string | null } {
  if (isStopped(state)) return { heading: '', line: null };
  switch (state.currentStep) {
    case 'DETECT_PREREQUISITES':
      return { heading: 'Getting things ready', line: `Checking what's already on this ${deviceNoun()}…` }; // the Android app sets up the phone itself
    case 'INSTALL_PREREQUISITES': {
      const active = activePrerequisite(state.prerequisites);
      return { heading: 'Getting things ready', line: active?.name === 'git' && isMac ? MAC_GIT_LINE : INSTALL_LINE };
    }
    case 'AUTHENTICATE':
      // Reopened: a long-time user landed here unasked, so say why. Only what the check knows: nothing can answer
      // (a sign-in ran out, or a key or model was removed), so no cause is named.
      return { heading: 'Choose how your assistant runs', line: state.reopened ? 'Nothing is ready to answer you. Choose one to keep chatting.' : null };
    case 'LAUNCH_WIZARD':
    case 'COMPLETE':
      return { heading: "You're all set", line: null };
    default: {
      // @ts-ignore — TS6133: the binding IS the exhaustiveness check
      const _exhaustive: never = state.currentStep;
      return { heading: '', line: null };
    }
  }
}

export function stoppedSentence(state: FirstRunState): string {
  if (state.stopReason === 'offline') return 'No internet connection. Connect, then try again.';
  if (state.stopReason === 'disk') return 'Not enough free space. Free up about 500 MB, then try again.';
  const failed = state.prerequisites.find((p) => p.status === 'failed');
  if (failed?.name === 'auth') return "Signing in didn't finish.";
  if (failed) return `${failed.displayName} couldn't be installed.`;
  return "This step didn't finish.";
}
