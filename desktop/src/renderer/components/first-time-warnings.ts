// The data half of <FirstTimeWarning> (FirstTimeWarning.tsx draws it): copy, acknowledgement
// flag and small-model test, testable without a DOM. Each warning shows once per install.
// Copy is honest, not scary, and never promises a safety net the app does not have.

import { ALWAYS_ASKS } from './PermissionsSection';
import { AGY_NOTICE_TITLE, agyNoticeWords } from '../../shared/agy-notice';

export type WarningKind = 'skip-permissions' | 'full-auto' | 'small-model' | 'agy-auto' | 'antigravity';

export interface WarningCopy {
  title: string;
  body: string[];
  bullets?: readonly string[];
  checkbox?: string;
  continueLabel: string;
}

// Both dangerous kinds share one checkbox sentence on purpose.
const I_UNDERSTAND = 'I understand the assistant can change or delete files without asking';

export const WARNING_COPY: Record<WarningKind, WarningCopy> = {
  'skip-permissions': {
    title: 'Before you turn on Skip permissions',
    body: [
      'Skip permissions lets the assistant run commands and change files without asking you first.',
      'That is faster. It also means a mistake reaches your files before you see it.',
      'Keep your own backups of anything you cannot replace.',
    ],
    checkbox: I_UNDERSTAND,
    continueLabel: 'Turn it on',
  },
  'full-auto': {
    title: 'Before you pick Full auto',
    body: [
      // The second sentence matters: the always-asks list cannot be complete, so never imply it is.
      'Full auto lets the assistant work without checking with you, except for the few things it always asks about. Those stops catch the most dangerous commands, but they can’t catch everything.',
      'The Permissions screen has an extra check, off unless you turn it on. It looks at commands before they run, not at browser clicks, web searches or ordinary file edits, and it can miss things.',
      'Anything else it can do on its own, including changing and deleting files, and a mistake reaches your files before you see it.',
      'Keep your own backups of anything you cannot replace.',
    ],
    // Verbatim from the Permissions page so the two never disagree.
    bullets: ALWAYS_ASKS,
    checkbox: I_UNDERSTAND,
    continueLabel: 'Use Full auto',
  },
  // Antigravity's Auto: facts only, since what it stops for is Antigravity's own judgement.
  'agy-auto': {
    title: 'Before you pick Auto',
    body: [
      'In Auto, Antigravity decides what to run without asking you. It can delete files, send changes online and work outside this folder.',
      'You can still press Stop.',
    ],
    checkbox: I_UNDERSTAND,
    continueLabel: 'Use Auto',
  },
  'small-model': {
    title: 'About smaller models',
    body: [
      'This is a smaller model. Smaller models cost less and can run on your own device.',
      'They also make more mistakes: they misread instructions more often and can damage files they were only meant to read.',
      'Start with work you can undo, and keep Ask mode on until you trust it.',
    ],
    continueLabel: 'Got it',
  },
  // No useFirstTimeGate here: the answer belongs to the computer (state/agy-notice.ts), so
  // <AgyNoticeDialog> passes the body.
  antigravity: { title: AGY_NOTICE_TITLE, body: agyNoticeWords(true), continueLabel: 'Continue' },
};

// ── Acknowledgement flag ─────────────────────────────────────────────────────
// Storage can be disabled or throw (Android WebView, remote): a warning that cannot record
// itself must still show, not crash the form.

export function warnedKey(kind: WarningKind): string {
  return `youcoded-warned-${kind}`;
}

export function hasAcknowledged(kind: WarningKind): boolean {
  try {
    return localStorage.getItem(warnedKey(kind)) === '1';
  } catch {
    return false;
  }
}

export function markAcknowledged(kind: WarningKind): void {
  try {
    localStorage.setItem(warnedKey(kind), '1');
  } catch {
  }
}

// ── Small-model test ─────────────────────────────────────────────────────────
// "Small" = at most 40B parameters, read from the model id or label; the file size is the
// fallback for a local model whose name has no count.

const SMALL_MODEL_MAX_PARAMS_B = 40;
const SMALL_MODEL_MAX_LOCAL_BYTES = 30e9;

// Matches "9b", "32b", not "a3b" or "llama3b". In a MoE name ("30b-a3b") the FIRST count is
// the total, which is what decides, so the first match is taken.
const PARAM_COUNT = /(?<![a-z0-9])(\d+(?:\.\d+)?)b(?![a-z])/i;

export function parseParamCountB(name: string | undefined): number | null {
  if (!name) return null;
  const m = PARAM_COUNT.exec(name);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function isSmallModel({
  modelId,
  modelLabel,
  localSizeBytes,
}: {
  modelId?: string;
  modelLabel?: string;
  localSizeBytes?: number;
}): boolean {
  // The id is the more reliable name, so it is asked first.
  const fromName = parseParamCountB(modelId) ?? parseParamCountB(modelLabel);
  if (fromName !== null) return fromName <= SMALL_MODEL_MAX_PARAMS_B;
  if (typeof localSizeBytes === 'number' && Number.isFinite(localSizeBytes)) {
    return localSizeBytes < SMALL_MODEL_MAX_LOCAL_BYTES;
  }
  return false;
}
