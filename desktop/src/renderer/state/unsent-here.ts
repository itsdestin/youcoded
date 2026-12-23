// Messages typed on this device for a chat that left before they went: listed in that chat's queued strip while it is watched here.
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MeshUnsentRow } from '../../shared/mesh-devices-types';
import { useWatchState } from './watch-state';

export const UNSENT_PREFIX = 'unsent:';
const by = new Map<string, { version: string; rows: MeshUnsentRow[] }>();
const subs = new Set<() => void>();
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };

async function read(sessionId: string, version: string, drop?: string): Promise<void> {
  const rows = (await window.claude.mesh?.unsent?.({ version, ...(drop ? { drop } : {}) })) ?? [];
  if (!rows.length && !by.has(sessionId)) return;
  if (rows.length) by.set(sessionId, { version, rows }); else by.delete(sessionId);
  for (const cb of [...subs]) cb();
}
export function unsentRow(sessionId: string, queueId: string): MeshUnsentRow | undefined {
  return by.get(sessionId)?.rows.find((r) => UNSENT_PREFIX + r.id === queueId);
}
export async function forgetUnsent(sessionId: string, queueId: string): Promise<void> {
  const version = by.get(sessionId)?.version;
  if (version) await read(sessionId, version, queueId.slice(UNSENT_PREFIX.length));
}
/** The strip's rows for them: held, so each goes only when the person says. */
export function useUnsentQueued(sessionId: string): Array<{ queueId: string; content: string; timestamp: number; attachments: string[]; status: 'waiting' | 'uncertain'; paused: true }> {
  const version = useWatchState(sessionId)?.version;
  useEffect(() => {
    if (!version) { if (by.delete(sessionId)) for (const cb of [...subs]) cb(); return undefined; }
    const ask = (): void => { void read(sessionId, version).catch((e) => console.warn('[mesh] could not read the unsent messages:', e)); };
    ask();
    return window.claude.mesh?.onNoticesChanged?.(ask);
  }, [sessionId, version]);
  const held = useSyncExternalStore(subscribe, () => by.get(sessionId));
  return useMemo(() => (held?.rows ?? []).map((r) => ({ queueId: UNSENT_PREFIX + r.id, content: r.content, timestamp: r.timestamp, attachments: r.attachments, status: r.uncertain ? 'uncertain' as const : 'waiting' as const, paused: true as const })), [held]);
}
