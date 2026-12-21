// agy-side-store.ts — what an Antigravity chat's stream carries that is NOT a transcript line (shared/agy-side-update.ts), per chat.
// WHY a small external store and not the chat reducer: usage, the command list and the mode are live facts several surfaces read (status bar,
// context popup, command drawer), they change rarely and never belong in a saved transcript. Readers subscribe to ONE chat's slice
// (performance.md rule 3: a selector store, never a whole-map context).
import { useSyncExternalStore } from 'react';
import type { AgyConfigState } from '../../shared/agy-model-types';
import type { AgySideUpdateEvent } from '../../shared/agy-side-update';
import type { AcpCommand } from '../../main/agy/acp-types';

export interface AgySideState {
  /** Live context size from agy (tokens used / window). ACP gives NO per-turn token totals, so nothing else is kept. */
  usage?: { used?: number; size?: number };
  /** The agent's own slash commands (names without the slash). */
  commands: AcpCommand[];
  /** Antigravity's own mode id ('default', 'accept-edits', ...). */
  modeId?: string;
  /** A mode change was asked for and Antigravity has not answered yet. */
  modePending?: boolean;
  /** A mode chosen during the running reply, which Antigravity applies from the next message (the chip notes it). */
  modeLater?: string;
  /** The family and thinking level agy reports for this chat, and the levels that family offers (undefined until agy has reported). */
  config?: AgyConfigState;
}

const EMPTY: AgySideState = Object.freeze({ commands: [] }) as AgySideState;
const states = new Map<string, AgySideState>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** Percent of the model's window still free, from agy's live context size; null until agy has sent both numbers. One sum for the bar and the usage card. */
export function agyContextLeft(side: AgySideState): number | null {
  const { used, size } = side.usage ?? {};
  return used != null && size ? Math.max(0, Math.min(100, Math.round(100 - (used / size) * 100))) : null;
}

/** Antigravity's mode id in its own words ('accept-edits' -> 'Accept edits'). WHY derived, not looked up: the id is what agy sends on every change. */
export function agyModeWords(id: string): string {
  const spaced = id.replace(/[-_]+/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : id;
}

/** Fold one side update into the chat's state. Returns the new state, or the same object when nothing changed. Pure; exported for tests. */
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
    // WHY the `config` report wins once it names a mode: the host sends one at every mode change, after a saved mode is put back too; this older
    // message can repeat what a conversation OPENED in (Default), and the chip would claim more asking than there is.
    case 'mode': return prev.modeId === update.currentModeId || prev.config?.mode ? prev : { ...prev, modeId: update.currentModeId };
    // WHY the whole state replaced: it is one fact (family + level + that family's levels) that always changes together.
    case 'config': return {
      ...prev, ...(update.mode ? { modeId: update.mode } : {}),
      config: { family: update.family, levels: update.levels, ...(update.level ? { level: update.level } : {}), ...(update.mode ? { mode: update.mode } : {}), ...(update.modes ? { modes: update.modes } : {}) },
    };
    // The rest is not stored: each becomes (or takes back) a line in the chat (agy-side-feed.ts). A kind only a newer computer sends is skipped.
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

/** The chip is dimmed while a mode change waits for its answer. WHY a chat that is gone is left alone: it would come back as an empty entry. */
export function setAgyModePending(sessionId: string, modePending: boolean): void {
  const prev = states.get(sessionId);
  if (!prev || !!prev.modePending === modePending) return;
  states.set(sessionId, { ...prev, modePending });
  notify();
}

export function getAgySide(sessionId: string | null | undefined): AgySideState {
  return (sessionId ? states.get(sessionId) : undefined) ?? EMPTY;
}

/**
 * Drop one chat's side state. WHY: a resumed chat REUSES its id, so without this it would show the old chat's commands, mode
 * and usage until agy happened to resend each. Called when a chat is destroyed or removed locally.
 */
export function forgetAgySide(sessionId: string): void {
  if (!states.delete(sessionId)) return;
  notify();
}

const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** One chat's side state. A null id (a chat that is not Antigravity) reads the shared empty state and never re-renders for others. */
export function useAgySide(sessionId: string | null | undefined): AgySideState {
  return useSyncExternalStore(subscribe, () => getAgySide(sessionId), () => EMPTY);
}

/** Tests only. */
export function resetAgySideForTests(): void { states.clear(); listeners.clear(); }
