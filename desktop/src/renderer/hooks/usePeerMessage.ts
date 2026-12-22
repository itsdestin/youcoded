import { useCallback, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { ToolCallState } from '../../shared/types';
import { peerMessageIdOf, type PeerDeliveryState } from '../../shared/peer-delivery';
import { isSessionMessage } from '../components/management-labels';
import { asString } from '../utils/tool-input';

/** Your title for the session a SendMessage went to, and what became of it. Only mounted cards subscribe (perf rules 3, 4). */

// Titles for Claude Code's session codes: one shared store.

let titles: Record<string, string> = {};
let fetchedAt = 0;
let inFlight = false;
const listeners = new Set<() => void>();
/** Mounted cards re-ask at most this often. */
const TITLES_MAX_AGE_MS = 30_000;

function refreshTitles(): void {
  if (inFlight || Date.now() - fetchedAt < TITLES_MAX_AGE_MS) return;
  const api = window.claude?.session;
  if (typeof api?.peerTitles !== 'function') return;
  inFlight = true;
  fetchedAt = Date.now();
  Promise.resolve(api.peerTitles())
    .then((next: Record<string, string> | undefined) => {
      if (!next || typeof next !== 'object') return;
      const same = Object.keys(next).length === Object.keys(titles).length && Object.entries(next).every(([k, v]) => titles[k] === v);
      if (same) return;
      titles = next;
      for (const l of listeners) l();
    })
    // benign: an older host has no such call, or it failed; codes stay as they are until the next ask.
    .catch(() => {})
    .finally(() => { inFlight = false; });
}

function subscribeTitles(listener: () => void): () => void {
  listeners.add(listener);
  refreshTitles();
  return () => { listeners.delete(listener); };
}

/** Without Claude Code's "[ab12]" suffix. */
function addressOf(tool: Pick<ToolCallState, 'input'>): string {
  return (asString(tool.input?.to) || asString(tool.input?.recipient)).replace(/\s*\[[0-9a-f]+\]$/, '');
}

const noSubscribe = () => () => {};

export function usePeerMessage(
  sessionId: string | undefined,
  tool: Pick<ToolCallState, 'toolName' | 'input' | 'response'>,
): { title?: string; delivery?: PeerDeliveryState } {
  const toSession = isSessionMessage(tool);
  const address = toSession ? addressOf(tool) : '';
  const title = useSyncExternalStore(toSession ? subscribeTitles : noSubscribe, () => (address ? titles[address] : undefined));
  const store = useChatStore();
  const msgId = toSession ? peerMessageIdOf(tool.response) : undefined;
  const getDelivery = useCallback(
    () => (sessionId && msgId ? store.getSession(sessionId)?.peerDeliveries?.[msgId] : undefined),
    [store, sessionId, msgId],
  );
  const subscribeDelivery = useCallback(
    (l: () => void) => (sessionId && msgId ? store.subscribeSession(sessionId, l) : () => {}),
    [store, sessionId, msgId],
  );
  const delivery = useSyncExternalStore(subscribeDelivery, getDelivery);
  return { ...(title ? { title } : {}), ...(delivery ? { delivery } : {}) };
}
