import { useCallback, useRef, useEffect, useState, useSyncExternalStore } from 'react';
import { SPECIALIST_DEFAULTS_CHANGED_EVENT } from '../components/SpecialistModelUnavailable';
import { isNotifyUserToolName } from '../../shared/notify-user';
import { useChatStore } from '../state/chat-context';
import type { SpecialistRunView, ToolCallState, SpecialistDefinitionView, DelegatedModelsView, SubagentSegment, SpecialistsListResult } from '../../shared/types';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';
import { needsUserAnswer } from '../utils/specialist-cards';
import type { RunningWorkItem } from '../../shared/running-work';
import { liveReport, specialistFacts } from '../state/native-run-facts';
import { notRunKind } from '../../shared/tool-result-words';

// Narrow selectors over the chat store for the two reads that cross Task cards (a `task_id`
// call naming another card's child; the status chip counting every child). Both return stable
// references, so a memoized ToolCard does not re-render on every session update.

function findSpecialistCardByChild(
  toolCalls: Map<string, ToolCallState>,
  childId: string,
): ToolCallState | undefined {
  for (const tool of toolCalls.values()) {
    if (tool.specialistRun?.childId === childId || tool.agentId === childId) return tool;
  }
  return undefined;
}

export function useSpecialistRunByChild(sessionId: string | undefined, childId: string | undefined): SpecialistRunView | undefined {
  const store = useChatStore();
  const subscribe = useCallback(
    (cb: () => void) => (sessionId ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId || !childId) return undefined;
    return findSpecialistCardByChild(store.getSession(sessionId).toolCalls, childId)?.specialistRun;
  }, [store, sessionId, childId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export type AskSegment = Extract<SubagentSegment, { type: 'tool' }>;

/** Everything the management popup shows for ONE helper, read off its Task card. */
export interface HelperView {
  run: SpecialistRunView;
  parentToolCallId: string;
  /** The live Task card: the popup renders its sections verbatim. */
  tool: ToolCallState;
  /** Asks waiting on the user, oldest first. */
  asks: AskSegment[];
  /** Live tool-call count (the ledger only writes it at the end). */
  toolCalls: number;
  group: 'needs-you' | 'working' | 'finished';
  /** How a settled helper ended; 'completed' while still going. A failure is never "finished". */
  outcome: 'completed' | 'failed' | 'stopped' | 'ended';
  /** The Task card is in an unfetched history page: nothing to "show in chat". */
  parked?: boolean;
  /** Which engine hired it. 'claude-code' rows are synthesized from the Agent card, so the popup
  *  must not offer controls that session cannot honor. */
  kind: HelperKind;
  /** Claude Code only: ended its turn but waits on something it started. */
  waiting?: boolean;
  /** Claude Code only: the launched subagent type ('Explore', 'Plan', …). */
  agentTypeLabel?: string;
  /** No start time on the card yet: print no elapsed figure rather than one measured from 0. */
  elapsedUnknown?: boolean;
}

type HelperKind = 'native' | 'claude-code';

export interface SpecialistSummary {
  helpers: HelperView[];
  needsYou: number;
  working: number;
  /** Settled cleanly; failed and stopped are counted apart. */
  finished: number;
  failed: number;
  stopped: number;
  /** Over, and nobody said how (Antigravity). */
  ended: number;
  /** What this session calls its helpers: "subagents" for Claude Code, "specialists" for native. */
  noun: 'specialist' | 'subagent';
}

const EMPTY: SpecialistSummary = { helpers: [], needsYou: 0, working: 0, finished: 0, failed: 0, stopped: 0, ended: 0, noun: 'specialist' };

function asText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
* A Claude Code subagent in the shape the popup already draws, read off its Agent card (CC
* writes no ledger record). Undefined for anything not STARTED: another card, or an Agent
* call still awaiting the user's yes.
*/
export function ccRunFromCard(
  parentToolCallId: string,
  tool: ToolCallState,
  item?: RunningWorkItem,
): { run: SpecialistRunView; agentTypeLabel?: string; elapsedUnknown: boolean } | undefined {
  // 'Agent' is Claude Code's subagent tool; 'Task' is the native harness's.
  if (tool.toolName !== 'Agent') return undefined;
  if (tool.status === 'awaiting-approval' || tool.preparing) return undefined;

  const agentType = asText(tool.input.subagent_type) || tool.agentType || (tool.input.subagent_type === '' ? '' : 'general-purpose'); // '' = said to have no kind (Antigravity)
  const description = asText(tool.input.description);
  // The description is the only per-launch text, so it names the helper.
  const title = description || agentType || 'Specialist';

  // Earliest stamped segment = when it started; a fresh agent has none yet (elapsedUnknown).
  let startedAt = Infinity;
  let lastAt = 0;
  let steps = 0;
  for (const seg of tool.subagentSegments ?? []) {
    if (seg.type === 'tool' && !isNotifyUserToolName(seg.toolName)) steps++;
    if (seg.timestamp === undefined) continue;
    if (seg.timestamp < startedAt) startedAt = seg.timestamp;
    if (seg.timestamp > lastAt) lastAt = seg.timestamp;
  }
  // While running use the computer's own start time: a resumed helper's first step is days old.
  if (item) startedAt = item.startedAt ?? Infinity;
  const elapsedUnknown = startedAt === Infinity;

  // A CC Agent call's result is only the LAUNCH receipt, so `tool.status` reads 'complete' at
  // once. The real state is ccBackground.
  const bg = tool.status === 'complete' ? tool.ccBackground?.status : undefined;
  const status: SpecialistRunView['status'] =
    tool.status === 'running' ? 'running'
      // Stopped or refused by the person is not a failure.
      : tool.status === 'failed' ? (notRunKind(tool.error) ? 'interrupted' : 'failed')
        : bg === 'running' ? 'running'
          : bg === 'failed' ? 'failed'
            : bg === 'stopped' ? 'interrupted'
              : bg === 'ended' ? 'ended'
                : 'completed';

  return {
    run: {
      // `agentId` arrives once the watcher binds the subagent; until then the card's id. Either is
      // stable for the card's life (React key and cache key).
      childId: tool.agentId ?? tool.toolUseId,
      parentToolCallId,
      agentType,
      title,
      description: description && description !== title ? description : undefined,
      // CC does not report detachment.
      background: false,
      status,
      startedAt: elapsedUnknown ? 0 : startedAt,
      // A finished helper needs an end time or its duration keeps climbing.
      endedAt: status === 'running' || elapsedUnknown ? undefined : lastAt,
      steps: steps || undefined,
    },
    agentTypeLabel: agentType || undefined,
    elapsedUnknown,
  };
}

/** A delivered report saying it failed outranks a "completed" run (as the popup's pill does). */
export function helperOutcome(run: SpecialistRunView, tool: ToolCallState): HelperView['outcome'] {
  if (run.status === 'interrupted') return 'stopped';
  if (run.status === 'ended') return 'ended';
  if (run.status === 'failed' || liveReport(tool)?.status === 'failed') return 'failed';
  return 'completed';
}

/** Everything the status chip and popup need. Returned by reference only when the KEY changes,
*  so the chip does not re-render on each streamed token. */
export function useSpecialistSummary(sessionId: string | undefined): SpecialistSummary {
  const store = useChatStore();
  const cache = useRef<{ key: string; value: SpecialistSummary }>({ key: '', value: EMPTY });
  const subscribe = useCallback(
    (cb: () => void) => (sessionId ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    if (!sessionId) return EMPTY;
    const session = store.getSession(sessionId);
    const helpers: HelperView[] = [];
    const keyParts: string[] = [];
    // Running Claude Code helpers by task id; loaded cards are taken off below.
    const unseen = new Map<string, RunningWorkItem>();
    for (const i of session.runningWork?.items ?? []) if (i.kind === 'agent') unseen.set(i.id, i);
    for (const [id, tool] of session.toolCalls) {
      // Claude Code subagents have no ledger record; derive one from the Agent card.
      const taskId = tool.ccBackground?.taskId ?? tool.agentId;
      const item = tool.toolName === 'Agent' && taskId ? unseen.get(taskId) : undefined;
      if (item) unseen.delete(item.id);
      const cc = tool.specialistRun ? undefined : ccRunFromCard(id, tool, item);
      const run = tool.specialistRun ?? cc?.run;
      if (!run) continue;
      // A resumed child sits on its hire card AND the resume card. It is ONE helper; the live card wins.
      const active = tool.specialistRun ? specialistFacts(tool.specialistRun).activeToolCallId : undefined;
      if (active && active !== id && session.toolCalls.has(active)) continue;
      const tools: AskSegment[] = [];
      for (const seg of tool.subagentSegments ?? []) if (seg.type === 'tool' && !isNotifyUserToolName(seg.toolName)) tools.push(seg);
      // Claude Code asks nest only when its hook stamps `agent_id`; never guess otherwise.
      // needsUserAnswer, not a requestId check: a nested password ask keeps its id in `passwordAsk`.
      const asks = tools.filter(needsUserAnswer);
      // An open ask means 'needs-you', whatever the run status says.
      const group: HelperView['group'] = asks.length > 0 ? 'needs-you' : run.status === 'running' ? 'working' : 'finished';
      helpers.push({
        run, parentToolCallId: id, tool, asks, toolCalls: tools.length, group, outcome: helperOutcome(run, tool),
        kind: cc ? 'claude-code' : 'native',
        agentTypeLabel: cc?.agentTypeLabel,
        elapsedUnknown: cc?.elapsedUnknown,
        ...(cc && run.status === 'running' && tool.ccBackground?.waiting ? { waiting: true } : {}),
      });
      // The card is replaced on every change; this string key approximates identity and must cover
      // everything the popup can display.
      const segs = tool.subagentSegments ?? [];
      const last = segs[segs.length - 1];
      keyParts.push([
        // `run.title`: CC rewrites the Agent call's `description` while arguments stream in.
        run.childId, run.status, run.title, run.stale ? 's' : '', run.steps ?? '', run.model?.label ?? '', segs.length,
        last ? `${last.type}:${last.id}:${'content' in last ? last.content.length : (last as AskSegment).status}` : '',
        tools.slice(-4).map(t => `${t.toolUseId}:${t.status}${t.response ? t.response.length : ''}`).join('+'),
        asks.map(a => a.requestId ?? a.passwordAsk?.requestId).join('+'),
        tool.status, tool.response?.length ?? '', tool.specialistReport ? tool.specialistReport.status + tool.specialistReport.text.length : '',
        // A CC helper can change state with only the ccBackground record.
        `${tool.ccBackground?.status ?? ''}${tool.ccBackground?.ending ?? ''}`, tool.ccBackground?.waiting ? 'w' : '', item?.startedAt ?? '',
      ].join(':'));
    }
    // A run whose card is not loaded is parked in session state: still counted, via a stand-in card.
    if (session.parkedSpecialistRuns?.size) {
      for (const [childId, run] of session.parkedSpecialistRuns) {
        if (helpers.some(h => h.run.childId === childId)) continue;
        const tool = { toolUseId: run.parentToolCallId, toolName: 'Task', input: {}, status: run.status === 'running' ? 'running' : 'complete', specialistRun: run } as ToolCallState;
        helpers.push({
          run, parentToolCallId: run.parentToolCallId, tool, asks: [], toolCalls: 0, kind: 'native', parked: true,
          group: run.status === 'running' ? 'working' : 'finished', outcome: helperOutcome(run, tool),
        });
        keyParts.push(`parked:${childId}:${run.status}:${run.seq ?? ''}:${run.steps ?? ''}:${run.stale ? 's' : ''}`);
      }
    }
    // Running helpers whose card is on an unloaded page: still counted, with a stand-in card.
    // The label check covers a launch hook beating the card's receipt (else one counts twice).
    for (const tool of session.toolCalls.values()) {
      if (unseen.size === 0) break;
      if (tool.toolName !== 'Agent' || tool.status !== 'running' || tool.agentId || tool.ccBackground) continue;
      for (const i of unseen.values()) if (i.label && i.label === tool.input.description) { unseen.delete(i.id); break; }
    }
    for (const i of unseen.values()) {
      const tool = {
        toolUseId: i.id, toolName: 'Agent', status: 'running', agentId: i.id,
        input: { ...(i.label ? { description: i.label } : {}), ...(i.agentType ? { subagent_type: i.agentType } : {}) },
      } as ToolCallState;
      const cc = ccRunFromCard(i.id, tool, i)!;
      helpers.push({
        run: cc.run, parentToolCallId: i.id, tool, asks: [], toolCalls: 0, group: 'working', outcome: 'completed',
        kind: 'claude-code', parked: true, agentTypeLabel: cc.agentTypeLabel, elapsedUnknown: cc.elapsedUnknown,
        ...(i.waiting ? { waiting: true } : {}),
      });
      keyParts.push(`cc:${i.id}:${i.label ?? ''}:${i.agentType ?? ''}:${i.waiting ? 'w' : ''}:${i.startedAt ?? ''}`);
    }
    const key = keyParts.join('|');
    if (key === cache.current.key) return cache.current.value;
    const value: SpecialistSummary = helpers.length === 0 ? EMPTY : {
      helpers,
      needsYou: helpers.filter(h => h.group === 'needs-you').length,
      working: helpers.filter(h => h.group === 'working').length,
      finished: helpers.filter(h => h.group === 'finished' && h.outcome === 'completed').length,
      failed: helpers.filter(h => h.group === 'finished' && h.outcome === 'failed').length,
      stopped: helpers.filter(h => h.group === 'finished' && h.outcome === 'stopped').length,
      ended: helpers.filter(h => h.group === 'finished' && h.outcome === 'ended').length,
      noun: helpers.some(h => h.kind === 'native') ? 'specialist' : 'subagent',
    };
    cache.current = { key, value };
    return value;
  }, [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

// Roster: a per-cwd cache shared by every card and Settings (the catalog also reads the
// project's own .claude/agents/, so different cwds see different rosters).

export type RosterCacheEntry =
  | { status: 'loading' }
  | { status: 'ready'; result: SpecialistsListResult }
  | { status: 'failed'; error: string }
  | { status: 'unavailable' };

/** The exact string a host without the native harness answers with for specialists:*.
*  A mismatch would read as retryable 'failed', with a Refresh that can never work.
*  Pinned by tests/specialist-roster-cache.test.ts. */
export const NOT_IMPLEMENTED_ON_MOBILE = 'not-implemented-on-mobile';

function cwdKey(cwd?: string): string {
  return cwd ?? '';
}

const rosterCache = new Map<string, RosterCacheEntry>();
const rosterSubs = new Map<string, Set<() => void>>();

function notify(key: string): void {
  for (const cb of rosterSubs.get(key) ?? []) cb();
}

async function loadRoster(cwd?: string, opts?: { ensurePersonalFolder?: boolean }): Promise<RosterCacheEntry> {
  try {
    const res: unknown = await window.claude.specialists.list({ cwd, ensurePersonalFolder: opts?.ensurePersonalFolder });
    if (res && typeof res === 'object' && Array.isArray((res as SpecialistsListResult).definitions)) {
      return { status: 'ready', result: res as SpecialistsListResult };
    }
    if (res && typeof res === 'object' && (res as { ok?: boolean }).ok === false) {
      const error = (res as { error?: unknown }).error;
      if (error === NOT_IMPLEMENTED_ON_MOBILE) return { status: 'unavailable' };
      return { status: 'failed', error: typeof error === 'string' ? error : 'Could not load specialists.' };
    }
    return { status: 'failed', error: 'Could not load specialists — unexpected response.' };
  } catch (e) {
    return { status: 'failed', error: (e as Error).message };
  }
}

/** Force a re-read for one cwd. `ensurePersonalFolder` creates the folder before any write,
*  so Settings' Open Folder has somewhere to open. */
export async function refreshSpecialistRoster(cwd?: string, opts?: { ensurePersonalFolder?: boolean }): Promise<void> {
  const key = cwdKey(cwd);
  rosterCache.set(key, { status: 'loading' });
  notify(key);
  const entry = await loadRoster(cwd, opts);
  rosterCache.set(key, entry);
  notify(key);
}

/** After the editor in Settings wrote or deleted a file: every cached folder is stale, and a hire card reading
 *  an old one would describe the wrong access. Re-read in place (no "Loading…" flash); drop the unwatched. */
export async function reloadSpecialistRosters(): Promise<void> {
  await Promise.all([...rosterCache.keys()].map(async (key) => {
    if (!rosterSubs.get(key)?.size) { rosterCache.delete(key); return; }
    rosterCache.set(key, await loadRoster(key || undefined));
    notify(key);
  }));
}

/** The roster for one cwd (global sources only when omitted), auto-loaded on first use and
*  shared by every subscriber. `ensurePersonalFolder` (Settings) rides this same load call:
*  a second effect would race it. */
export function useSpecialistRoster(cwd?: string, opts?: { ensurePersonalFolder?: boolean }): RosterCacheEntry {
  const key = cwdKey(cwd);
  const [, force] = useState(0);
  // A ref, not a dep: Settings passes a fresh object every render.
  const ensureRef = useRef(opts?.ensurePersonalFolder);
  ensureRef.current = opts?.ensurePersonalFolder;
  useEffect(() => {
    let subs = rosterSubs.get(key);
    if (!subs) { subs = new Set(); rosterSubs.set(key, subs); }
    const cb = () => force(n => n + 1);
    subs.add(cb);
    // An ensuring caller always refreshes on mount (another caller may have filled the cache
    // without ensuring, or the folder was deleted). A 'failed' entry is retried on a new mount.
    if (ensureRef.current || !rosterCache.has(key) || rosterCache.get(key)?.status === 'failed') {
      void refreshSpecialistRoster(cwd, { ensurePersonalFolder: ensureRef.current });
    }
    return () => { subs!.delete(cb); };
  }, [key, cwd]);
  // Retry after a remote reconnect, only while failed; the first subscriber marks 'loading'.
  useOnRemoteReconnect(() => {
    if (rosterCache.get(key)?.status === 'failed') void refreshSpecialistRoster(cwd);
  });
  return rosterCache.get(key) ?? { status: 'loading' };
}

// One refetch per (cwd, agentId), module-level so an unknown id never loops.
const definitionMissRetried = new Set<string>();

/** One hire's definition. An unknown id refetches once: definition files can appear mid-session
*  and nothing pushes that to the card. */
export function useSpecialistDefinition(cwd: string | undefined, agentId: string | undefined): SpecialistDefinitionView | undefined {
  const roster = useSpecialistRoster(cwd);
  const key = cwdKey(cwd);
  useEffect(() => {
    if (!agentId) return;
    if (roster.status !== 'ready') return;
    if (roster.result.definitions.some(d => d.id === agentId)) return;
    const missKey = `${key}::${agentId}`;
    if (definitionMissRetried.has(missKey)) return;
    definitionMissRetried.add(missKey);
    void refreshSpecialistRoster(cwd);
  }, [roster, key, agentId, cwd]);
  if (!agentId) return undefined;
  if (roster.status !== 'ready') return undefined;
  return roster.result.definitions.find(d => d.id === agentId);
}

function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** Where this helper came from, for a surface with no other context (above all the hire consent
*  card: a repo's own helper vs yours). `folders` tells a project's .claude/agents apart from
*  ~/.claude/agents: both are tagged 'claude-code'. */
function definedBy(view: SpecialistDefinitionView, folders?: SpecialistsListResult['folders']): string {
  if (view.source === 'builtin') return 'Built in';
  const path = view.path ?? '';
  if (view.source === 'personal') return `Your specialists folder · ${basename(path)}`;
  const isProject = !!folders?.project && path.startsWith(folders.project);
  return isProject
    ? `This project's .claude/agents/${basename(path)}`
    : `Your ~/.claude/agents/${basename(path)}`;
}

/** `definedBy` minus what the Settings group heading already says ('' drops the line). Claude
*  Code keeps the folder, since that heading covers two. Settings only. */
export function provenanceWithinGroup(view: SpecialistDefinitionView, folders?: SpecialistsListResult['folders']): string {
  if (view.source === 'builtin') return '';
  if (view.source === 'personal') return basename(view.path ?? '');
  return definedBy(view, folders);
}

export function useDelegatedModels(enabled = true): [DelegatedModelsView | null, (next: DelegatedModelsView) => void] {
  const [tiers, setTiers] = useState<DelegatedModelsView | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const load = async () => {
      try {
        const t = await window.claude.specialists.getDelegatedModels();
        // `'budget' in t`: the unsupported-host `{ok:false,error}` is truthy too and would be cast.
        if (live && t && typeof t === 'object' && 'budget' in t) setTiers(t as DelegatedModelsView);
      } catch { /* benign: tiers stay null, and the UI says "not set" */ }
    };
    void load();
    // A hire card stays up while the person chooses a model in Settings.
    window.addEventListener(SPECIALIST_DEFAULTS_CHANGED_EVENT, load);
    return () => { live = false; window.removeEventListener(SPECIALIST_DEFAULTS_CHANGED_EVENT, load); };
  }, [enabled]);
  return [tiers, setTiers];
}
