// What an Antigravity stream carries that is not a transcript line (shared/agy-side-update.ts).
// A small external store, not the chat reducer: live facts several surfaces read, never saved.
import { useSyncExternalStore } from 'react';
import type { AgyConfigState } from '../../shared/agy-model-types';
import type { AgySideUpdateEvent } from '../../shared/agy-side-update';
import type { AcpCommand } from '../../main/agy/acp-types';

export interface AgySideState {
  /** Live context size; ACP gives no per-turn totals. */
  usage?: { used?: number; size?: number };
  /** The agent's slash commands, without the slash. */
  commands: AcpCommand[];
  /** Antigravity's own mode id ('default', 'accept-edits', ...). */
  modeId?: string;
  /** A mode change was asked for and Antigravity has not answered yet. */
  modePending?: boolean;
  /** Chosen during a running reply; applies from the next message. */
  modeLater?: string;
  /** Family, thinking level and the levels on offer, once agy reports. */
  config?: AgyConfigState;
}

const EMPTY: AgySideState = Object.freeze({ commands: [] }) as AgySideState;
const states = new Map<string, AgySideState>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** Percent of the window free; null until both numbers arrive. */
export function agyContextLeft(side: AgySideState): number | null {
  const { used, size } = side.usage ?? {};
  return used != null && size ? Math.max(0, Math.min(100, Math.round(100 - (used / size) * 100))) : null;
}

/** 'accept-edits' -> 'Accept edits', derived because agy sends the id. */
export function agyModeWords(id: string): string {
  const spaced = id.replace(/[-_]+/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : id;
}

/** Fold one update; the same object when nothing changed. */
export function reduceAgySide(prev: AgySideState, update: AgySideUpdateEvent['update']): AgySideState {
  switch (update.kind) {
    case 'usage': {
      const usage = { ...prev.usage, ...(update.used !== undefined ? { used: update.used } : {}), ...(update.size !== undefined ? { size: update.size } : {}) };
      return prev.usage && prev.usage.used === usage.used && prev.usage.size === usage.size ? prev : { ...prev, usage };
    }
    case 'commands': return { ...prev, commands: update.commands };
    case 'mode-later': {
      const mode = update.mode ?? undefined;
      if (prev.modeLater === mode) return prev;
      const { modeLater: _drop, ...rest } = prev;
      return mode ? { ...rest, modeLater: mode } : rest;
    }
    // `config` wins once it names a mode: this older message can repeat the mode a conversation
    // OPENED in, claiming more asking than there is.
    case 'mode': return prev.modeId === update.currentModeId || prev.config?.mode ? prev : { ...prev, modeId: update.currentModeId };
    // Family, level and levels change together: replace.
    case 'config': return {
      ...prev, ...(update.mode ? { modeId: update.mode } : {}),
      config: { family: update.family, levels: update.levels, ...(update.level ? { level: update.level } : {}), ...(update.mode ? { mode: update.mode } : {}), ...(update.modes ? { modes: update.modes } : {}) },
    };
    // The rest become chat lines (agy-side-feed.ts); unknown kinds are skipped.
    default: return prev;
  }
}

export function applyAgySideUpdate(e: AgySideUpdateEvent): void {
  const prev = states.get(e.sessionId) ?? EMPTY;
  const next = reduceAgySide(prev, e.update);
  if (next === prev) return;
  states.set(e.sessionId, next);
  notify();
}

/** Dims the chip while a change waits. A gone chat is left alone. */
export function setAgyModePending(sessionId: string, modePending: boolean): void {
  const prev = states.get(sessionId);
  if (!prev || !!prev.modePending === modePending) return;
  states.set(sessionId, { ...prev, modePending });
  notify();
}

export function getAgySide(sessionId: string | null | undefined): AgySideState {
  return (sessionId ? states.get(sessionId) : undefined) ?? EMPTY;
}

/** Forget a chat: a resumed chat reuses its id and would show the old one's state. */
export function forgetAgySide(sessionId: string): void {
  if (!states.delete(sessionId)) return;
  notify();
}

const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** A null id reads the shared empty state. */
export function useAgySide(sessionId: string | null | undefined): AgySideState {
  return useSyncExternalStore(subscribe, () => getAgySide(sessionId), () => EMPTY);
}

/** Tests only. */
export function resetAgySideForTests(): void { states.clear(); listeners.clear(); }
