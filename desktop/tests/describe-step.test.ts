import { describe, it, expect, afterEach } from 'vitest';
import { setConnectionMode } from '../src/renderer/platform';
import { describeStep, isStopped, stoppedSentence } from '../src/renderer/components/first-run/describe-step';
import type { FirstRunState } from '../src/shared/first-run-types';

function state(overrides: Partial<FirstRunState> = {}): FirstRunState {
  return {
    currentStep: 'DETECT_PREREQUISITES',
    prerequisites: [
      { name: 'node', displayName: 'Node.js', status: 'waiting' },
      { name: 'git', displayName: 'Git', status: 'waiting' },
      { name: 'claude', displayName: 'Claude Code', status: 'waiting' },
      { name: 'auth', displayName: 'Sign in', status: 'waiting' },
    ],
    overallProgress: 0,
    statusMessage: '',
    authMode: 'none',
    authComplete: false,
    ...overrides,
  };
}

describe('describeStep — the heading and grey line per step', () => {
  const installing = (name: string) => state({
    currentStep: 'INSTALL_PREREQUISITES',
    prerequisites: [{ name, displayName: name, status: 'installing' }],
  });

  it('gives each step its own heading', () => {
    const headings = (['DETECT_PREREQUISITES', 'INSTALL_PREREQUISITES', 'AUTHENTICATE', 'COMPLETE'] as const)
      .map((currentStep) => describeStep(state({ currentStep }), false).heading);
    headings.forEach((h) => expect(h).toBeTruthy());
    expect(headings[1]).toBe(headings[0]); // detect and install share the "getting ready" heading
    expect(new Set(headings).size).toBe(3);
  });

  // Deck first-run-4 P4-1: no tool names while things go well — the same line whichever tool installs.
  it('says the same plain line whichever tool is installing, without naming it', () => {
    const lines = ['node', 'git', 'claude'].map((n) => describeStep(installing(n), false).line);
    expect(new Set(lines).size).toBe(1);
    expect(lines[0]).toBeTruthy();
    expect(lines[0]).not.toMatch(/node|git|claude/i);
    expect(describeStep(state({ currentStep: 'INSTALL_PREREQUISITES' }), false).line).toBe(lines[0]);
  });

  it('tells a Mac user something extra only while Git installs', () => {
    expect(describeStep(installing('git'), true).line).not.toBe(describeStep(installing('git'), false).line);
    expect(describeStep(installing('node'), true).line).toBe(describeStep(installing('node'), false).line);
  });

  it('heads the sign-in step with no grey line', () => {
    expect(describeStep(state({ currentStep: 'AUTHENTICATE' })).line).toBeNull();
  });
});

describe('isStopped / stoppedSentence — the failure card', () => {
  it('a failed tool stops setup and is named in the sentence', () => {
    const s = state({
      currentStep: 'INSTALL_PREREQUISITES',
      lastError: 'Error: HTTP 503 downloading …PortableGit…',
      prerequisites: [{ name: 'git', displayName: 'Git', status: 'failed' }],
    });
    expect(isStopped(s)).toBe(true);
    expect(stoppedSentence(s)).toBe("Git couldn't be installed.");
    // The card carries its own title, so the page heading steps aside.
    expect(describeStep(s)).toEqual({ heading: '', line: null });
  });

  // A refused OpenRouter key sets lastError with nothing failed, on the sign-in step:
  // the three ways in are still there, so it is a message, not a stop.
  it('a refused key on the sign-in step is not a stop', () => {
    const s = state({ currentStep: 'AUTHENTICATE', lastError: "OpenRouter didn't accept this key." });
    expect(isStopped(s)).toBe(false);
    // WHY compared with the same step without the error: the refused key must not change what the step says.
    expect(describeStep(s).heading).toBe(describeStep(state({ currentStep: 'AUTHENTICATE' })).heading);
  });

  it('an off-step failure (no disk space) stops with a general sentence', () => {
    const s = state({ currentStep: 'INSTALL_PREREQUISITES', lastError: 'Insufficient disk space' });
    expect(isStopped(s)).toBe(true);
    expect(stoppedSentence(s)).toBe("This step didn't finish.");
  });

  it('a timed-out sign-in stops with its own sentence', () => {
    const s = state({
      currentStep: 'AUTHENTICATE',
      lastError: 'Sign-in timed out. Try again?',
      prerequisites: [{ name: 'auth', displayName: 'Sign in', status: 'failed' }],
    });
    expect(isStopped(s)).toBe(true);
    expect(stoppedSentence(s)).toBe("Signing in didn't finish.");
  });
});

describe('describeStep — the detect line names the device it runs on', () => {
  afterEach(() => { delete (globalThis as any).window?.__PLATFORM__; setConnectionMode('local'); });
  const detect = () => describeStep(state(), false).line;
  it('says "computer" on desktop', () => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.__PLATFORM__ = 'electron';
    expect(detect()).toBe("Checking what's already on this computer…");
  });
  it('says "phone" in the Android app talking to its own backend', () => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.__PLATFORM__ = 'android';
    setConnectionMode('local');
    expect(detect()).toBe("Checking what's already on this phone…");
  });
  it('keeps "computer" for a phone paired to a computer', () => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.__PLATFORM__ = 'android';
    setConnectionMode('remote');
    expect(detect()).toBe("Checking what's already on this computer…");
  });
});
