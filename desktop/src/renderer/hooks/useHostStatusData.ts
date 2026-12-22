// The computer's status push (every 10 s) and the first read of its sync warnings, held for the status bar, the
// badges and the feeds. An identical push is dropped here, so an idle app draws nothing.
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
  /** The ChatGPT plan's rolling windows (Sign in with ChatGPT, 2026-09-04),
   *  pushed beside Claude's on status:data. Shown only for a session bound to
   *  a 'chatgpt' provider — see the StatusBar props below. */
  chatgptUsage: any;
  /** The Antigravity plan's limits, one entry per model group (shared/agy-usage.ts). */
  agyUsage: AgyUsage | null;
  announcement: any;
  updateStatus: any;
  model: string | null;
  contextMap: Record<string, number>;
  gitBranchMap: Record<string, string>;
  sessionStatsMap: Record<string, SessionStats>;
  // Cross-window/cross-platform attention feed (main's `lastAttentionBySession`,
  // pushed every ~10s) — remote browsers have always used this for their dots;
  // desktop now also reads it for a peer window's sessions in the switcher,
  // since a peer session has no local chat-store entry to derive a color from.
  attentionMap: Record<string, string>;
  syncWarnings: SyncWarning[] | null;
  lastSyncEpoch: number | null;
  syncInProgress: boolean;
  /** Backups a copy is running for right now; only the desktop backend sends it (absent = none). */
  copyingBackendIds?: string[];
  backupMeta: any;
}

/** Keep the previous list when the new one has the same ids (so an unchanged push redraws nothing); [] when absent. */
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
  // Read by feeds registered once, which need today's numbers and not the ones at mount.
  const statusDataRef = useRef(statusData);
  statusDataRef.current = statusData;

  // Remote attention diffing: tracks the last-seen attentionMap from status:data
  // so we only dispatch ATTENTION_STATE_CHANGED when a session's state actually flips.
  const prevAttentionRef = useRef<Record<string, string>>({});
  // Perf: last status:data payload (serialized). Main pushes every 10s even
  // when nothing changed; without this guard the unconditional setStatusData
  // re-rendered the whole app tree at idle, forever.
  const lastStatusJsonRef = useRef<string | null>(null);
  // Did the last status push carry ChatGPT plan usage? Main starts (and stops)
  // that usage poll the moment the browser sign-in completes or the user signs
  // out, so this yes/no answer flipping is a reliable, app-wide "the ChatGPT
  // account just changed" signal. WHY we need one at all: the only other place
  // that notices a sign-in is the card inside the Settings popup, and the
  // sign-in happens in a BROWSER TAB — close Settings on the way back from the
  // browser and the card is gone before the sign-in lands, so a conversation on
  // a plan model would show no usage chips and no plan on /usage until the app
  // was restarted. For anyone who never signs in with ChatGPT this value is
  // `false` on every push forever and nothing below ever runs.
  const hadChatGptUsageRef = useRef(false);

  useEffect(() => {
    const statusHandler = window.claude.on.statusData((data) => {
      // Skip byte-identical payloads. Safe to skip the attention diff below
      // too: an identical payload implies an identical attentionMap, which
      // was already folded into prevAttentionRef when first seen.
      const json = JSON.stringify(data);
      if (json === lastStatusJsonRef.current) return;
      lastStatusJsonRef.current = json;
      noteAgyNotice(data.agyNotice);
      noteAgyUsage(data.agyUsage); // WHY here: main sends status only when it changes, so a Settings card opened later reads the held copy
      const chatgptUsage = pruneExpiredUsage(data.chatgptUsage);
      // Signed in or signed out since the last push → the list of providers and
      // models has changed, so anything showing "which plan is this session on"
      // has to look again. See hadChatGptUsageRef above for why the Settings
      // card cannot be relied on to notice this itself.
      const hasChatGptUsage = chatgptUsage != null;
      if (hasChatGptUsage !== hadChatGptUsageRef.current) {
        hadChatGptUsageRef.current = hasChatGptUsage;
        invalidateProviderTypeCache();
      }
      setStatusData((prev) => ({
        ...prev,
        // A window past its reset time is stale, not current — see pruneExpiredUsage.
        usage: pruneExpiredUsage(data.usage),
        chatgptUsage,
        agyUsage: data.agyUsage ?? null,
        announcement: data.announcement,
        updateStatus: data.updateStatus,
        syncWarnings: Array.isArray(data.syncWarnings) ? data.syncWarnings : [],
        lastSyncEpoch: data.lastSyncEpoch ?? prev.lastSyncEpoch,
        syncInProgress: data.syncInProgress ?? prev.syncInProgress,
        // WHY the identity check: this push lands every 10 s; a fresh [] each time would redraw the status bar for nothing.
        copyingBackendIds: sameIds(prev.copyingBackendIds, data.copyingBackendIds),
        backupMeta: data.backupMeta ?? prev.backupMeta,
        contextMap: data.contextMap || prev.contextMap,
        gitBranchMap: data.gitBranchMap || prev.gitBranchMap,
        sessionStatsMap: data.sessionStatsMap || prev.sessionStatsMap,
        attentionMap: data.attentionMap || prev.attentionMap,
      }));

      // Diff attentionMap and dispatch per-session when state flips.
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

  // Seed syncWarnings once at mount so a danger badge shows instantly at
  // launch. Ongoing updates ride the status:data push (same authoritative
  // .sync-warnings.json source) — the old 15s getStatus poll duplicated data
  // the push already carried and woke the main process for nothing.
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
