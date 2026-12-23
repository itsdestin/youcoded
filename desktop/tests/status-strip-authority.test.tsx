// @vitest-environment jsdom
// desktop/tests/status-strip-authority.test.tsx
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { StatusStrip } from '../src/renderer/components/ui/StatusStrip';
import { inScopeFiles, readStripped } from './helpers/guard-scope';

// K5 (status strip) and K9 (danger zone). A strip is a subsystem's running state plus the
// one action that moves it on; a problem notice with buttons is a <Callout actions>.
// Most source checks are workspace ast-grep rules (scripts/ast-grep/rules/); only the exact
// per-file counts of the debt lists live here.

afterEach(cleanup);

function strip(): HTMLElement {
  return screen.getByText('message').closest('.bg-inset') as HTMLElement;
}

describe('StatusStrip', () => {
  it('is one geometry regardless of tone', () => {
    const seen = new Set<string>();
    for (const tone of ['ok', 'warn', 'idle', 'busy'] as const) {
      cleanup();
      render(<StatusStrip tone={tone}>message</StatusStrip>);
      seen.add(strip().className);
    }
    expect(seen.size, 'tone must not change the container').toBe(1);
  });

  it('a state at rest gets a dot; a state in motion gets a spinner', () => {
    render(<StatusStrip tone="ok">message</StatusStrip>);
    expect(strip().querySelector('.rounded-full')).not.toBeNull();
    cleanup();
    render(<StatusStrip tone="busy">message</StatusStrip>);
    expect(strip().querySelector('.rounded-full'), 'busy replaces the dot').toBeNull();
  });

  it('carries the one action that resolves the state', () => {
    // A running state's one way forward. (A problem notice's buttons go in
    // <Callout actions> instead — decisions.md P-2.)
    render(<StatusStrip tone="idle" action={<button>Set up</button>}>message</StatusStrip>);
    expect(screen.getByRole('button', { name: 'Set up' })).toBeInTheDocument();
  });

  it('detail is a quieter second line, not a second status', () => {
    render(<StatusStrip tone="busy" detail="This may take a few minutes">message</StatusStrip>);
    const detail = screen.getByText('This may take a few minutes');
    expect(detail.className).toContain('text-3xs');
    expect(screen.getByText('message').className).toContain('text-xs');
  });
});

// ── Adoption ────────────────────────────────────────────────────────────────


/**
 * Known debt, counted per file so it cannot grow. Unlisted files are held at zero by the
 * matching ast-grep rule, which names these files under `ignores:`; change both together
 * (youcoded-dev's check.sh fails if the lists differ).
 */

// Centred, colour-carrying status paragraphs on surfaces outside the settings
// menu family. Genuine K5 candidates — a status line with nowhere to put the
// action that resolves it — but on screens this tranche does not touch.
const CENTRED_STATUS_ELSEWHERE: Record<string, { count: number; why: string }> = {
  // count 0 is kept so the entry matches the ast-grep rule's ignores: list.
  'FirstRunView.tsx': { count: 0, why: 'first-run setup screen, not a settings menu — both matches fixed 2026-09-29' },
  'ShareSheet.tsx': { count: 0, why: 'share flow — both matches fixed 2026-09-29' },
  // The one match is a green link styled as a button, not a status line.
};

// `someError || 'A hardcoded guess'`: the remaining error-message audit
// (docs/error-message-standards.md). Each needs a judgement: is a real detail available?
const HARDCODED_ERROR_FALLBACK: Record<string, { count: number; why: string }> = {
  'AccountSection.tsx': { count: 1, why: "'Could not export data'" },
  'SyncMainBackup.tsx': { count: 1, why: "'Could not remove this device.'" },
  // 6 -> 4 (small-fixes-2): the sign-in step's two "Sign-in failed" fallbacks now say only what is certain.
  'SyncSetupWizard.tsx': { count: 4, why: 'four install / repo-create branches' },
};

describe('status adoption', () => {
  it('no status line in the settings family is a centred coloured paragraph', () => {
    // `text-center` on a <p> with a status colour has no room for the action that resolves the
    // state. A source read because a rule cannot express a per-file count.
    const drift: string[] = [];
    const seen = new Set<string>();
    for (const file of inScopeFiles()) {
      const name = file.split(/[\\/]/).pop()!;
      const allowed = CENTRED_STATUS_ELSEWHERE[name]?.count;
      if (allowed === undefined) continue;
      seen.add(name);
      const src = readStripped(file);
      let n = 0;
      for (const m of src.matchAll(/className="[^"]*text-center[^"]*"/g)) {
        if (/text-(green|amber|red)-\d{3}|text-destructive-fg/.test(m[0])) n++;
      }
      if (n !== allowed) drift.push(`${name}: ${n} centred status lines, expected ${allowed}`);
    }
    // A listed file that moved or vanished would leave an exemption for whatever takes its name.
    for (const name of Object.keys(CENTRED_STATUS_ELSEWHERE)) {
      if (!seen.has(name)) drift.push(`${name} is exempted but no longer in scope — drop it`);
    }
    expect(drift, 'A subsystem status line is a <StatusStrip>.').toEqual([]);
  });

  it('no user-facing error falls back to a hardcoded cause', () => {
    // Never replace the real error with a guess: any quoted `||` fallback on an *Error
    // variable. A source read because a rule cannot express a per-file count.
    const drift: string[] = [];
    const seen = new Set<string>();
    for (const file of inScopeFiles()) {
      const name = file.split(/[\\/]/).pop()!;
      const allowed = HARDCODED_ERROR_FALLBACK[name]?.count;
      if (allowed === undefined) continue;
      seen.add(name);
      const src = readStripped(file);
      const n = [...src.matchAll(/\b\w*[eE]rror\s*\|\|\s*['"][^'"]+['"]/g)].length;
      if (n !== allowed) drift.push(`${name}: ${n} hardcoded error fallbacks, expected ${allowed}`);
    }
    // A listed file no longer in scope is a stale exemption.
    for (const name of Object.keys(HARDCODED_ERROR_FALLBACK)) {
      if (!seen.has(name)) drift.push(`${name} is exempted but no longer in scope — drop it`);
    }
    expect(
      drift,
      'Show the real error, or say you do not have one and offer Report bug / Diagnose with the assistant '
        + '(<ErrorState mode="general">). A hardcoded fallback asserts a cause nobody verified. '
        + 'The counts above are the v1.3.1 audit backlog — they may shrink, never grow.',
    ).toEqual([]);
  });
});
