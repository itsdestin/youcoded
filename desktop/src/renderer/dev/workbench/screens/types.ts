import type { ScenarioId } from '../scenarios';

// One entry of the screen list (index.ts explains the list).
export type ScreenEntry = {
  /** Path-style name, e.g. `settings/assistant/cloud`. */
  name: string;
  /** Groups for `shoot --tag`. */
  tags: readonly string[];
  /** Workbench scenario the screen needs (default: `default`). */
  scenario?: ScenarioId;
  /** A window size other than the default 1440×900 (a phone is 390×844). */
  viewport?: { width: number; height: number };
  /** Extra workbench URL switches, e.g. `{ fail: 'tags.list' }`. */
  params?: Readonly<Record<string, string>>;
  /** A practice session to select first (fixtures/sessions.ts; wb-2 is native). */
  session?: string;
  /** Milliseconds to wait before the picture, for a state that changes on its own. Keep rare. */
  waitMs?: number;
  /** A selector that must exist inside the Page iframe first: the screen mark can show while the page inside is
   * still drawing. */
  frameReady?: string;
  /** Steps replayed once the screen shows: a button label to click, or `{ do: 'key', key }`. Saves a
   * workbench-only switch in production code. */
  open?: readonly (string | { readonly do: string; readonly [k: string]: unknown })[];
  /** The mark this state ends on when a dialog hands over to another. */
  mark?: string;
  /** `'after'`: only the new code has it, so a before/after skips the before side. Remove once both do. */
  newIn?: 'after';
  /** What is new in a `newIn` state, in plain words: filled from whats-new.ts by index.ts, never set by hand. */
  whatsNew?: string;
  /** Why Escape steps back inside the popup; `shoot --check` then expects every layer to stay open. */
  escapeStepsBack?: string;
  /** Escape puts another popup on top: `top` is its name. It lands over every layer (a confirm), or with
   * `replaces` takes the place of the top one (the popup this one was opened from). */
  escapeShows?: { top: string; replaces?: boolean; why: string };
  /** Why Escape asks a question first; `shoot --check` then expects one layer added and every other still open. */
  escapeAsks?: string;
  /** Another screen this one is EXPECTED to look identical to, and why. */
  sameAs?: { name: string; why: string };
};

