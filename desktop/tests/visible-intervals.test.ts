import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { RENDERER, readStripped, assertScopeIsPopulated, assertPatternMatches } from './helpers/guard-scope';

// Inventory of renderer `setInterval(` callers: each must gate on visibility itself or be in
// the allowlist with a reason. The list is meant to shrink, and a stale entry fails.
const TIMER = /\bsetInterval\(/;
// watchParticleGate (components/particle-gate.ts) checks visibilityState itself, plus window focus on desktop.
const GATED = /document\.hidden|visibilityState|visibilitychange|useVisibleInterval|watchParticleGate/;

// Path relative to src/renderer → one-line reason it is allowed to tick unseen.
const ALLOWLIST: Record<string, string> = {
  'components/office/EditorFrame.tsx': 'only while a save is finishing: keeps its message true, then stops',
  'components/assistant-settings/AssistantSettings.tsx': 're-renders every 4s only while the Assistant dialog is open',
  'components/mesh/project-copy-switch.ts': '2s "is the chat tab still there" check, only while a finished copy waits for a reply to end before its chat switches; ends with the wait',
  'components/mesh/CameraScan.tsx': 'the code-scan tick runs only while the camera view of the Join screen is open',
  'components/ExpiredApprovalActions.tsx': '2s terminal re-read only while a kept (hook-closed) permission card is on screen — the menu it offers must track the live terminal',
  'components/read-aloud/ReadAloudChip.tsx': 'workbench-only photo helper (card #267): polls for at most 10s, and only with ?readAloudDemo=1; the real reading uses no timer',
  'components/guide/GuideRing.tsx': '250ms anchor re-measure while a first-run tour ring is shown',
  'components/guide/GuideTour.tsx': '300ms anchor-presence check while a first-run tour is running',
  'components/LocalModelSettingsDialog.tsx': '2s settings re-read while a local-model dialog is open',
  'components/ThinkingIndicator.tsx': 'word rotation (2.5s), retry countdown (1s) and prefill tick (250ms), each only while a reply is in flight',
  'hooks/usePlanMenu.ts': "500ms plan-menu re-read only while a plan-approval card is on screen; its \"can't read the options\" fallback is time-based and a static terminal sends no updates",
  'hooks/useVoiceInput.ts': '500ms seconds counter only while the microphone is listening',
  'recording/mic.ts': "the workbench's FAKE microphone only (a design review never opens a real one): a 100 ms tick while a made-up recording is being photographed",
  'voice-capture.ts': '1s "has the microphone stopped sending sound?" check, only while the microphone is open and no render work; it must keep running when the window is hidden, since dictation can continue there',
  'state/account-context.tsx': 'account refresh every 15 minutes — negligible',
  'dev/workbench/mock/models.ts': 'workbench-only fake backend, never in the shipped app',
  'dev/workbench/BuddyPractice.tsx': 'photo-only build page (shoot), never in the shipped app',
  'dev/workbench/fixtures/kit-pieces-page.ts': 'workbench-only, never in the shipped app: says its demo menu is open, only while it is',
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    if (!/\.(ts|tsx)$/.test(full) || full.includes('.test.')) return [];
    return [full];
  });
}

const rel = (abs: string) => abs.slice(RENDERER.length + 1).split('\\').join('/');

describe('renderer intervals are visibility-gated or allowlisted with a reason', () => {
  const files = walk(RENDERER);
  assertScopeIsPopulated(files, 300);
  assertPatternMatches(TIMER, 'const id = window.setInterval(() => tick(), 500);', 'a setInterval call');
  assertPatternMatches(GATED, "document.addEventListener('visibilitychange', onVis);", 'a visibilitychange listener');
  assertPatternMatches(GATED, 'const stopGate = watchParticleGate(onRun, true);', 'the particle gate');

  const timerFiles = files.filter((f) => TIMER.test(readStripped(f))).map(rel);

  it('sees the known timer files (non-vacuity)', () => {
    expect(timerFiles).toContain('components/ThinkingIndicator.tsx');
    expect(timerFiles).toContain('components/mascot/MascotRig.tsx');
  });

  it('every file that calls setInterval is gated on visibility or allowlisted', () => {
    const offenders = timerFiles.filter((f) => !GATED.test(readStripped(join(RENDERER, f))) && !(f in ALLOWLIST));
    expect(
      offenders,
      `These renderer files call setInterval( without checking document.hidden / visibilityState / visibilitychange ` +
        `(or a useVisibleInterval-style hook) and are not in ALLOWLIST (tests/visible-intervals.test.ts):\n  ${offenders.join('\n  ')}\n` +
        `Gate the timer on visibility, or add the file to ALLOWLIST with a one-line reason it may tick while nobody is looking.`,
    ).toEqual([]);
  });

  it('every allowlist entry still names a file that needs it', () => {
    const stale = Object.keys(ALLOWLIST).filter((f) => {
      if (!timerFiles.includes(f)) return true;                       // gone, or no longer calls setInterval
      return GATED.test(readStripped(join(RENDERER, f)));            // now gated — the entry is dead weight
    });
    expect(
      stale,
      `ALLOWLIST entries whose file no longer calls setInterval( ungated — delete them so the list stays an honest inventory:\n  ${stale.join('\n  ')}`,
    ).toEqual([]);
  });

  it('gives every allowlist entry a reason', () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(reason.length, `${file} is allowlisted with no reason`).toBeGreaterThan(10);
    }
  });
});
