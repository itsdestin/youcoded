// The editors' own settings, kept across documents in <userData>/office-editor-settings.json. Each document has a
// fresh origin, so editor localStorage starts empty. Allow-list checked on the way in AND out: nothing about
// documents, names or recent lists may reach disk.
import path from 'node:path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { promises as fsp } from 'node:fs';
import { log } from '../logger';

const FILE = 'office-editor-settings.json';
const target = (userData: string) => path.join(userData, FILE);

// Written by every editor under its own prefix (de-, sse-, pe-).
const SHARED = [
  'settings-unit', 'settings-zoom', 'last-zoom', 'settings-fontrender', 'settings-paste-button',
  'settings-show-alt-hints', 'settings-spellcheck', 'spellcheck-ignore-numbers-words',
  'spellcheck-ignore-uppercase-words', 'settings-livecomment', 'settings-resolvedcomment',
  'settings-review-hover-mode', 'settings-datetime-default',
  // AutoCorrect on/off choices only; word lists are typed text.
  'settings-autoformat-bulleted', 'settings-autoformat-double-space', 'settings-autoformat-fl-cells',
  'settings-autoformat-fl-sentence', 'settings-autoformat-hyperlink', 'settings-autoformat-hyphens',
  'settings-autoformat-numbered', 'settings-autoformat-smart-quotes', 'settings-autoformat-new-rows',
  'settings-letter-exception-cells', 'settings-letter-exception-sentence', 'settings-math-correct-replace-type',
  'equation-input-latex',
  'compact-toolbar', 'view-compact-toolbar', 'hidden-status', 'hidden-leftmenu', 'hidden-rightmenu',
  'mainmenu-width', 'rightmenu-width', 'comments-sort', 'review-mode', 'review-mode-editor',
  'quick-access-save', 'quick-access-print', 'quick-access-quick-print', 'quick-access-undo',
  'quick-access-redo', 'quick-access-start-over',
  // "Don't show again" warnings.
  'hide-copywarning', 'hide-quick-print-warning',
];
const ONE_EDITOR = [
  'de-settings-smart-selection', 'de-settings-compatible', 'de-settings-numeral', 'de-settings-western-font-size',
  'de-show-hiddenchars', 'de-show-tableline', 'de-zoom-multipage', 'de-outline-wrap', 'de-outline-fontsize',
  'de-hide-save-compatible',
  'sse-settings-r1c1', 'sse-settings-func-locale', 'sse-settings-decimal-separator', 'sse-settings-group-separator',
  'sse-settings-use-base-separator', 'sse-settings-reg-settings', 'sse-settings-def-sheet-rtl',
  'sse-settings-function-tooltip', 'sse-settings-smooth-scroll', 'sse-spellcheck-locale', 'sse-hidden-formula',
  'sse-freeze-shadow', 'sse-compact-statusbar', 'sse-celleditor-expand', 'sse-hide-sheet-view-tip',
  'pe-settings-showgrid', 'pe-settings-showguides', 'pe-settings-showsnaplines', 'pe-hidden-notes', 'pe-settings-shaperatio',
  'app-settings-screen-reader',
];
// Deliberately absent: theme and tab keys, rulers, autosave/save mode (YouCoded owns these), macros, guest identity,
// recent lists.
const ALLOWED: ReadonlySet<string> = new Set([
  ...['de-', 'sse-', 'pe-'].flatMap((p) => SHARED.map((k) => p + k)),
  ...ONE_EDITOR,
]);

/** Every allowed value is short. */
const MAX_VALUE = 64;

export function isEditorSettingKey(key: string): boolean {
  return ALLOWED.has(key);
}

/** A string sets, null forgets. */
export function cleanEditorSettings(v: unknown): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!ALLOWED.has(k)) continue;
    if (val === null || (typeof val === 'string' && val.length <= MAX_VALUE)) out[k] = val;
  }
  return out;
}

function parse(raw: string | null): Record<string, string> {
  if (raw === null) return {};
  try {
    const all = cleanEditorSettings((JSON.parse(raw) as { settings?: unknown })?.settings);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (v !== null) out[k] = v;
    return out;
  } catch {
    // An unreadable file must never stop a document opening.
    return {};
  }
}

/** Never throws. */
export async function readEditorSettings(userData: string): Promise<Record<string, string>> {
  try {
    return parse(await fsp.readFile(target(userData), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') log('WARN', 'Office', 'editor settings could not be read', { code: (e as NodeJS.ErrnoException)?.code ?? null });
    return {};
  }
}

// Editors can report one toggle together.
let queue: Promise<unknown> = Promise.resolve();

/** Atomic, locked, and skipped when nothing changes. */
export function saveEditorSettings(userData: string, changes: unknown): Promise<void> {
  const clean = cleanEditorSettings(changes);
  if (!Object.keys(clean).length) return Promise.resolve();
  const run = queue.then(async () => {
    const done = await mutateFileUnderLock(target(userData), (raw) => {
      const now = parse(raw);
      let changed = false;
      for (const [k, v] of Object.entries(clean)) {
        if (v === null ? k in now : now[k] !== v) changed = true;
        if (v === null) delete now[k]; else now[k] = v;
      }
      return changed ? JSON.stringify({ settings: now }, null, 2) : null;
    });
    if (!done) log('WARN', 'Office', 'editor settings not saved (file busy)');
  });
  queue = run.catch(() => {});
  return run;
}
