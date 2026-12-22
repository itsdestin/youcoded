// The computer's status push (every 10s) and first sync warnings. An identical push is dropped, so an idle app draws nothing.
import { useState, useEffect, useRef } from 'react';
import { useChatDispatch } from '../state/chat-context';
import { pruneExpiredUsage } from '../state/usage-snapshot';
import { invalidateProviderTypeCache } from './use-provider-type';
import type { SyncWarning } from '../../main/sync-state';
import { type AgyUsage } from '../../shared/agy-usage';
import { noteAgyUsage } from '../state/agy-usage-held';
import { noteAgyNotice } from '../state/agy-notice';

interface SessionStats {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  contextTokens: number | null;
  contextUsedTokens?: number | null;
  duration: number | null;       // seconds (converted from ms in statusline.sh)
  apiDuration: number | null;    // seconds (converted from ms in statusline.sh)
  linesAdded: number | null;
  linesRemoved: number | null;
}

interface StatusDataState {
  usage: any;
  /** ChatGPT plan usage, only for a chat billed to it. */
  chatgptUsage: any;
  /** Antigravity plan limits per model group (shared/agy-usage.ts). */
  agyUsage: AgyUsage | null;
  announcement: any;
  updateStatus: any;
  model: string | null;
  contextMap: Record<string, number>;
  gitBranchMap: Record<string, string>;
  sessionStatsMap: Record<string, SessionStats>;
  // The computer's attention word, for chats this screen holds no messages of.
  attentionMap: Record<string, string>;
  syncWarnings: SyncWarning[] | null;
  lastSyncEpoch: number | null;
  syncInProgress: boolean;
  /** Backups copying now; desktop only. */
  copyingBackendIds?: string[];
  backupMeta: any;
}

/** Keep the previous list when unchanged; [] when absent. */
function sameIds(prev: string[] | undefined, next: unknown): string[] {
  const n = Array.isArray(next) ? (next as string[]) : [];
  const p = prev ?? NO_IDS;
  return p.length === n.length && p.every((id, i) => id === n[i]) ? p : n.length === 0 ? NO_IDS : n;
}
const NO_IDS: string[] = [];

export function useHostStatusData() {
  const dispatch = useChatDispatch();
  const [statusData, setStatusData] = useState<StatusDataState>({
    usage: null, chatgptUsage: null, agyUsage: null, announcement: null, updateStatus: null,
    model: null, contextMap: {}, gitBranchMap: {}, sessionStatsMap: {},
    attentionMap: {},
    syncWarnings: [],
    lastSyncEpoch: null, syncInProgress: false, backupMeta: null,
  });
  // Feeds registered once read today's numbers through this.
  const statusDataRef = useRef(statusData);
  statusDataRef.current = statusData;

  // Last attentionMap, to dispatch only on change.
  const prevAttentionRef = useRef<Record<string, string>>({});
  // Main pushes every 10s unchanged; without this the whole app re-renders at idle.
  const lastStatusJsonRef = useRef<string | null>(null);
  // A flip is the one app-wide sign of signing in or out of ChatGPT (it finishes in a browser).
  const hadChatGptUsageRef = useRef(false);

  useEffect(() => {
    const statusHandler = window.claude.on.statusData((data) => {
      // An identical payload also means an identical attentionMap.
      const json = JSON.stringify(data);
      if (json === lastStatusJsonRef.current) return;
      lastStatusJsonRef.current = json;
      noteAgyNotice(data.agyNotice);
      noteAgyUsage(data.agyUsage); // WHY here: main sends status only when it changes, so a Settings card opened later reads the held copy
      const chatgptUsage = pruneExpiredUsage(data.chatgptUsage);
      // The account changed: chats' plan names must be re-read.
      const hasChatGptUsage = chatgptUsage != null;
      if (hasChatGptUsage !== hadChatGptUsageRef.current) {
        hadChatGptUsageRef.current = hasChatGptUsage;
        invalidateProviderTypeCache();
      }
      setStatusData((prev) => ({
        ...prev,
        // A window past its reset is stale (pruneExpiredUsage).
        usage: pruneExpiredUsage(data.usage),
        chatgptUsage,
        agyUsage: data.agyUsage ?? null,
        announcement: data.announcement,
        updateStatus: data.updateStatus,
        syncWarnings: Array.isArray(data.syncWarnings) ? data.syncWarnings : [],
        lastSyncEpoch: data.lastSyncEpoch ?? prev.lastSyncEpoch,
        syncInProgress: data.syncInProgress ?? prev.syncInProgress,
        copyingBackendIds: sameIds(prev.copyingBackendIds, data.copyingBackendIds),
        backupMeta: data.backupMeta ?? prev.backupMeta,
        contextMap: data.contextMap || prev.contextMap,
        gitBranchMap: data.gitBranchMap || prev.gitBranchMap,
        sessionStatsMap: data.sessionStatsMap || prev.sessionStatsMap,
        attentionMap: data.attentionMap || prev.attentionMap,
      }));

      // Dispatch attention flips.
      const incoming = (data?.attentionMap ?? {}) as Record<string, string>;
      const prev = prevAttentionRef.current;
      for (const [sessionId, state] of Object.entries(incoming)) {
        if (prev[sessionId] !== state) {
          dispatch({
            type: 'ATTENTION_STATE_CHANGED',
            sessionId,
            state: state as any,
          });
        }
      }
      prevAttentionRef.current = incoming;
    });
    return () => { window.claude.off('status:data', statusHandler); };
  }, [dispatch]);

  // Sync warnings once at launch; status pushes carry them after.
  useEffect(() => {
    const claude = window.claude;
    if (!claude?.sync?.getStatus) return;
    claude.sync.getStatus()
      .then((s: any) => {
        if (!Array.isArray(s?.warnings)) return;
        setStatusData((prev) =>
          prev.syncWarnings && prev.syncWarnings.length > 0
            ? prev // a status:data push beat us — it's the fresher source
            : { ...prev, syncWarnings: s.warnings });
      })
      .catch(() => {}); // benign: the status push carries the same warnings within 10 s
  }, []);

  return { statusData, statusDataRef };
}
