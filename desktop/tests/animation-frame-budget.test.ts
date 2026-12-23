import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { RENDERER, readSource } from './helpers/guard-scope';

// The frame-budget reasoning is in tests/animation-css-budget.test.ts. Component pins are ast-grep rules
// (scripts/ast-grep/rules/; see .claude/rules/session-strip-motion.md); what stays reads STYLESHEETS plus
// one cross-file comparison.
// The reader normalises line endings (a CRLF checkout fails literal-`\n` regexes) and deletes block
// comments only.
const read = (...p: string[]) => readSource(join(RENDERER, ...p)).replace(/\/\*[\s\S]*?\*\//g, '');

// The motion vocabulary: a token drifting back to a hand-written curve breaks nothing visibly.
describe('motion vocabulary', () => {
  const globals = read('styles', 'globals.css');

  it('defines three curves, none of which overshoots', () => {
    // --ease-* tokens never overshoot (control points inside [0, 1]); the switch arrival may, and is
    // deliberately not a token (@keyframes switch-arrival).
    expect(globals).toMatch(/--ease-reveal:\s*cubic-bezier\(0\.25,\s*0\.1,\s*0\.25,\s*1\)/);
    expect(globals).toMatch(/--ease-out:\s*cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\)/);
    expect(globals).toMatch(/--ease-settle:/);
    expect(globals).not.toMatch(/--ease-bounce/);
    for (const m of globals.matchAll(/--ease-[a-z]+:\s*cubic-bezier\(([^)]+)\)/g)) {
      for (const n of m[1].split(',').map(Number)) expect(n).toBeLessThanOrEqual(1);
    }
  });

  it('defines three durations — Soft, with the Spring arrival\'s length', () => {
    expect(globals).toMatch(/--dur-hover:\s*180ms/);
    expect(globals).toMatch(/--dur-reveal:\s*260ms/);
    expect(globals).toMatch(/--dur-switch:\s*380ms/);
  });

  it('never draws a dot touching the pill in hand — veiled by proximity, moved while hidden', () => {
    // A dragged pill must never visually touch other sessions' dots, so they are hidden at once, with no fade
    // out. The component half is ast-grep.
    expect(globals).toMatch(/\.session-pill--veiled \{ opacity: 0 !important; transition-duration: 0s !important; \}/);
    expect(globals).not.toMatch(/pill-hop|data-yield/);
  });

  it('puts them in the theme-independent :root block', () => {
    // Motion tokens are in a bare `:root` and no `[data-theme=…]` block, or a colours-only community theme
    // drops the app's motion.
    expect(globals).toMatch(/(^|\n):root \{[^}]*--ease-out/);
    for (const block of globals.split(/\[data-theme=/).slice(1)) {
      expect(block.slice(0, block.indexOf('}'))).not.toMatch(/--ease-out|--dur-hover/);
    }
  });

  it('keeps the rest of :root intact beside the tokens', () => {
    // The tokens and the app-wide variables must share one :root block.
    const root = globals.match(/(^|\n):root \{[^}]*\}/)?.[0] ?? '';
    expect(root).toMatch(/--dur-switch/);
    expect(root).toMatch(/--bottom-chrome-total:/);
    expect(root).toMatch(/--frame-edge:/);
  });

  it('has no review scaffolds left — only the picked values remain', () => {
    // The review-only scaffolds (speed, select-on, arrival, yield) stay deleted; the winners are plain values.
    expect(globals).not.toMatch(/data-yield|--pill-yield/);
    expect(globals).not.toMatch(/data-motion|data-arrival|--switch-lift|--switch-ease/);
    // index.tsx's `?arrival=` param and SessionStrip's select-on scaffold are
    // ast-grep: index-no-arrival-scaffold, session-strip-no-select-on-scaffold.
    expect(globals).toMatch(/@keyframes switch-arrival \{[^}]*translateY\(14px\)/);
    expect(globals).toMatch(/\.switch-arrival \{\s*animation: switch-arrival var\(--dur-switch\) cubic-bezier\(0\.34, 1\.56, 0\.64, 1\) 1;/);
  });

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

  it('puts nothing but the dot and the name on a pill — the runtime lives in the menu', () => {
    // A pill is a dot and a name: no runtime badge (runtime and model sit under the name in the All Sessions
    // menu). The component half is ast-grep session-strip-pill-is-dot-and-name.
    expect(globals).not.toMatch(/session-pill__badge|badge-in/);
  });

  it('lays the name out once and fades what does not fit', () => {
    // The label box clips and the name is max-content, so it never re-ellipsises mid-animation. The tail
    // (LABEL_TAIL_PX) must match the mask stop and name padding in globals.css: a cross-file check.
    const label = read('components/header', 'pill-label-style.ts');
    const tail = Number(label.match(/LABEL_TAIL_PX = (\d+)/)?.[1]);
    expect(tail).toBeGreaterThan(0);
    expect(globals).toMatch(new RegExp(`\\.session-pill__label\\s*\\{[^}]*calc\\(100% - ${tail}px\\)`));
    expect(globals).toMatch(new RegExp(`\\.session-pill__name\\s*\\{[^}]*width: max-content;[^}]*padding-right: ${tail}px`));
  });

  it('declares isBeingDragged exactly twice in SessionStrip', () => {
    // Exactly two `isBeingDragged` derivations (row pill and All Sessions menu row). The shape is ast-grep
    // session-strip-drag-visuals-are-state, which cannot count.
    const strip = read('components', 'SessionStrip.tsx') + read('components/header', 'SessionMenuLists.tsx');
    expect(strip.match(/const isBeingDragged = dragId === s\.id && dragActive;/g)?.length).toBe(2);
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
