import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { RENDERER, readSource } from './helpers/guard-scope';

// The frame-budget reasoning is in tests/animation-css-budget.test.ts. Component pins are ast-grep rules
// (scripts/ast-grep/rules/; see .claude/rules/session-strip-motion.md); what stays reads STYLESHEETS plus
// one cross-file comparison.
// The reader normalises line endings (a CRLF checkout fails literal-`\n` regexes) and deletes block
// comments only.
const read = (...p: string[]) => readSource(join(RENDERER, ...p)).replace(/\/\*[\s\S]*?\*\//g, '');

// Perpetual-animation and reduced-motion guards on the stylesheet. Exact curves,
// durations and token values are judged by screenshot review, not pinned here.
describe('motion budget', () => {
  const globals = read('styles', 'globals.css');

  it('defines the arrival animation with a finite iteration count', () => {
    // Perpetual animation is the thing this file exists to prevent. One run.
    expect(globals).toMatch(/\.switch-arrival\s*\{[^}]*animation:[^;]*switch-arrival/);
    expect(globals).not.toMatch(/\.switch-arrival\s*\{[^}]*infinite/);
    expect(globals).not.toMatch(/session-pill--veiled[^}]*animation/);
  });

  it('gates the arrival animation on reduced motion AND Reduce visual effects', () => {
    expect(globals).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*\.switch-arrival[^}]*\}/);
    expect(globals).toMatch(/\[data-reduced-effects\] \.switch-arrival/);
    // The veil is a plain class, not an animation — nothing to gate.
  });

});

describe('the microphone budgets every frame it presents', () => {
  // The mic animates for minutes under direct view; its ring must be stepped. The inline level ring is
  // ast-grep voice-button-level-ring-stepped.
  const globals = read('styles', 'globals.css');

  it('steps the breathing ring rather than smoothing it', () => {
    expect(globals).toMatch(/\.voice-mic-on\s*\{[^}]*steps\(/);
  });

  it('steps the recording dot', () => {
    expect(globals).toMatch(/\.voice-rec-dot\s*\{[^}]*steps\(/);
  });

  it('steps the loudness bars, which move for the whole dictation', () => {
    // `linear` here is a frame every refresh for as long as the mic is open:
    // the height transition retriggers on every level event, ten a second.
    expect(globals).toMatch(/\.voice-bar\s*\{\s*transition:\s*height\s+\d+ms\s+steps\(/);
    expect(globals).not.toMatch(/\.voice-bar\s*\{\s*transition:[^}]*linear/);
  });

});
