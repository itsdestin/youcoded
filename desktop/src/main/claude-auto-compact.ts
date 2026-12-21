import type { AutoCompactState } from '../shared/claude-control-types';

// The size at which Claude Code summarizes a chat by itself, and how full the chat is against it.
//
// WHY this exists (Destin, 2026-12): since Claude Code 2.1.336 the status line's percentage is measured against the auto-compact
// size (400k on a 1M model), but the app kept multiplying it by the model's full window, so a chat holding 193k read as 480k.
// The status line never says which size it used, so it is read from where Claude Code keeps it.

/** Claude Code's own default on a model that holds a million tokens (`/autocompact` shows "auto (400k tokens)", 2.1.350). */
const DEFAULT_ON_LARGE_MODELS = 400_000;
const LARGE_MODEL = 1_000_000;
/** The smallest size Claude Code accepts. */
const SMALLEST = 100_000;
/** Below this the whole-number percentage is too coarse to tell one size from another. */
const READABLE_PERCENT = 10;

type Settings = Record<string, any>;
interface Reading { used: number | null; usedPercent: number | null; modelId: string | null; modelWindow: number }

const validSize = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= SMALLEST ? n : null;
};
/** `claude-opus-5-5[1m]` and `claude-opus-5-5` are one entry in Claude Code's settings. */
const settingsKey = (modelId: string | null): string => (modelId ?? '').replace(/\[[^\]]*\]$/, '');
const switchedOn = (v: unknown): boolean => v === true || ['1', 'true', 'yes', 'on'].includes(String(v ?? '').toLowerCase());
const near = (a: number, b: number): boolean => Math.abs(a - b) <= b * 0.07;

export class AutoCompactSizes {
  /** What each open chat runs at. WHY remembered: Claude Code reads the saved size once, when a chat starts, so a change made in
   *  one chat does not reach the others already open. */
  private readonly running = new Map<string, { key: string; size: number; staleReading?: string }>();
  private readonly lastReading = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  /** Claude Code accepted a new size for this chat. */
  noteSet(sessionId: string, size: number): void {
    const current = this.running.get(sessionId);
    // WHY staleReading: the last status line was measured against the old size and must not talk the app out of the new one.
    this.running.set(sessionId, { key: current?.key ?? '', size, staleReading: this.lastReading.get(sessionId) });
    for (const listener of this.listeners) listener();
  }

  keepOnly(sessionIds: { has(id: string): boolean }): void {
    for (const id of this.running.keys()) if (!sessionIds.has(id)) this.running.delete(id);
    for (const id of this.lastReading.keys()) if (!sessionIds.has(id)) this.lastReading.delete(id);
  }

  state(sessionId: string, r: Reading, settings: Settings, env: Record<string, string | undefined>): AutoCompactState {
    const fromEnv = (name: string) => env[name] ?? settings.env?.[name];
    const key = settingsKey(r.modelId);
    const cap = (n: number) => Math.min(n, r.modelWindow);
    const off = settings.autoCompactEnabled === false || switchedOn(fromEnv('DISABLE_AUTO_COMPACT')) || switchedOn(fromEnv('DISABLE_COMPACT'));
    if (off) return { size: r.modelWindow, modelWindow: r.modelWindow, enabled: false };
    const forced = validSize(fromEnv('CLAUDE_CODE_AUTO_COMPACT_WINDOW'));
    if (forced) return { size: cap(forced), modelWindow: r.modelWindow, enabled: true, fixed: true };

    const perModel = settings.modelSettings?.[key]?.autoCompactWindow;
    const standard = r.modelWindow >= LARGE_MODEL ? DEFAULT_ON_LARGE_MODELS : r.modelWindow;
    const saved = cap(validSize(perModel ?? settings.autoCompactWindow) ?? standard);
    let run = this.running.get(sessionId);
    if (!run) this.running.set(sessionId, run = { key, size: saved });
    else if (!run.key) run.key = key;
    else if (run.key !== key) this.running.set(sessionId, run = { key, size: saved });

    const reading = `${r.used}/${r.usedPercent}`;
    this.lastReading.set(sessionId, reading);
    if (run.staleReading !== undefined && run.staleReading !== reading) delete run.staleReading;
    let size = cap(run.size);
    // The reading itself says which size Claude Code is using. It settles what the settings file cannot: a size typed in the
    // terminal, set by a project or a launch option, or a default Claude Code has since changed.
    if (run.staleReading === undefined && r.used && r.usedPercent != null && r.usedPercent >= READABLE_PERCENT && r.usedPercent < 100) {
      const measured = (r.used / r.usedPercent) * 100;
      if (!near(measured, size)) {
        if (near(measured, saved)) size = saved;
        // WHY not when it matches the whole model: a reopened chat is measured that way until its first new message, then jumps.
        else if (!near(measured, r.modelWindow) && measured >= SMALLEST * 0.93) size = cap(Math.round(measured / 10_000) * 10_000);
      }
    }
    return { size, modelWindow: r.modelWindow, enabled: true };
  }
}

/** One per app: the size switch reports here and the status feed reads it. */
export const autoCompactSizes = new AutoCompactSizes();

/**
 * A chat's status-line figures with the window it is really measured against, and the percent left from the true token count.
 * WHY from the count: Claude Code's own percentage changes meaning when a reopened chat gets its first message (full window
 * before, auto-compact size after), which is the jump Destin saw.
 */
export function withAutoCompact(
  sessionId: string, stats: Record<string, any>, percentLeft: number | undefined,
  settings: Settings, env: Record<string, string | undefined>, sizes: AutoCompactSizes = autoCompactSizes,
): { stats: Record<string, any>; percentLeft: number | undefined } {
  const modelWindow = stats.contextTokens;
  if (typeof modelWindow !== 'number' || modelWindow <= 0) return { stats, percentLeft };
  // A count above the model's window is a whole-chat total from an old Claude Code, not what the chat holds now.
  const used = typeof stats.inputTokens === 'number' && stats.inputTokens >= 0 && stats.inputTokens <= modelWindow ? stats.inputTokens : null;
  const autoCompact = sizes.state(sessionId, {
    used, modelWindow,
    usedPercent: typeof stats.contextUsedPercent === 'number' ? stats.contextUsedPercent : null,
    modelId: typeof stats.modelId === 'string' ? stats.modelId : null,
  }, settings, env);
  if (used === null) return { stats: { ...stats, autoCompact }, percentLeft };
  return {
    stats: { ...stats, contextTokens: autoCompact.size, contextUsedTokens: used, autoCompact },
    percentLeft: Math.max(0, Math.min(100, Math.round(100 - (used / autoCompact.size) * 100))),
  };
}
