// Builds the workbench's timelines by replaying conversation fixtures through the REAL reducer and app
// serializer, handed to App's `on.seedChat` (nothing outside <App/> can reach dispatch).
import { chatReducer } from '../../state/chat-reducer';
import { serializeChatState, type ChatState, type SerializedChatState } from '../../state/chat-types';
import { loadFixture } from './fixture-loader';
import { setMediaJobs } from '../../state/media-jobs-store';
import { setLimitResume } from '../../state/limit-resume-store';
import { VIDEO_IDS } from './fixtures/media/media-mock';
import type { SessionTotals } from '../../state/session-totals';
import type { ScenarioId } from './scenarios';
import { RUNS } from './specialist-runs';
import { AGY_SESSION_CONTEXT } from './fixtures/agy-session-context';
// A picture the practice chat can draw (react-markdown drops data: URLs).
import shootPictureUrl from '../../components/brand/app-icon-192.png';

// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const convos = import.meta.glob('./fixtures/conversations/*.jsonl', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

// One conversation per bubble-grouping case, replayed into wb-2 with `?seed=bubbles-<name>`; outside the
// conversations glob so the default workbench is untouched.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const bubbleConvos = import.meta.glob('./fixtures/bubbles/*.jsonl', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

/** Ids match fixtures/sessions.ts; a fixture with no mapping is skipped. */
const SESSION_FOR: Record<string, string> = {
  'claude-code': 'wb-1',
  native: 'wb-2',
  // wb-3 is the ChatGPT-plan session.
  chatgpt: 'wb-3',
  specialists: 'wb-11',
  // site.jsonl plays into the site scenario's one session.
  site: 'site-1',
};

/** `?stalled=1` replays the parked-turn line (off by default). `location` guard: a node test imports this. */
function stalledRequested(): boolean {
  if (typeof location === 'undefined') return false;
  return new URLSearchParams(location.search).get('stalled') === '1';
}

/** `?planLimit=1` replays the used-up-plan error. Same guard. */
function planLimitRequested(): boolean | 'official' {
  if (typeof location === 'undefined') return false;
  const v = new URLSearchParams(location.search).get('planLimit');
  return v === 'official' ? 'official' : v === '1';
}

/** `?providerError=<case>` replays one OpenRouter failure card. Same guard. */
function providerErrorRequested(): string | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('providerError');
}

/** `?seed=long-<N>`: wb-2 holds N finished turns of very different heights, to prove the first draw cannot jump
 * (tests/journeys/first-draw-stability.json). Deterministic. */
// WHY not exported: only this file uses it; an unused export pushes knip over its ceiling.
function longConversation(turns: number): string {
  const lines: string[] = [];
  for (let i = 0; i < turns; i++) {
    lines.push(JSON.stringify({ type: 'user_message', text: `Question ${i}: ${'please look at this part of the project and tell me what you find '.repeat(1 + (i % 4))}` }));
    // Sized like real answers: the cost is drawing that much markdown and code.
    const words = [30, 240, 90, 520, 150, 700, 60][i % 7];
    const prose = Array.from({ length: words }, (_, w) => `word${(i * 7 + w) % 97}`).join(' ');
    if (i % 3 === 0) {
      lines.push(JSON.stringify({ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `ls -la dir${i}`, description: `List dir ${i}` } }));
      lines.push(JSON.stringify({ type: 'tool_result', tool_use_id: `t${i}`, content: `file-a\nfile-b\nfile-c ${i}` }));
    }
    const code = i % 2 === 0 ? `\n\n\`\`\`ts\n${Array.from({ length: 30 + (i % 25) }, (_, l) => `const v${l} = compute(${l + i}, "item-${l}"); // note ${l}`).join('\n')}\n\`\`\`\n` : '';
    lines.push(JSON.stringify({ type: 'assistant_text', partId: `p${i}`, text: `Answer ${i}. ${prose}.${code}` }));
    lines.push(JSON.stringify({ type: 'turn_complete' }));
  }
  return lines.join('\n');
}

function seedRequested(): string | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('seed');
}

function currentScenario(): ScenarioId | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('scenario') as ScenarioId | null;
}

// Totals per native scenario, all on wb-2. statusbar-local/-metered/-unpriced share tokens; -delegated adds 3
// specialist runs.
const NATIVE_TOKENS = {
  inputTokens: 84_000, outputTokens: 3_200, cacheReadTokens: 61_000, cacheCreationTokens: 900,
} as const;

// 'statusbar-local' is free; 'statusbar-unpriced' is metered with no published rate (NOT free);
// 'statusbar-delegated' is a free parent with metered specialists.
const STATUSBAR_TOTALS_OVERRIDE: Partial<Record<ScenarioId, { sessionId: string; totals: SessionTotals }>> = {
  // The CC bar reads tokens from totals, so without this entry In/Out/Cached/Reuse vanish. Cost stays unpriced:
  // a CC session's cost comes from the statusline.
  'statusbar-cc': {
    sessionId: 'wb-1',
    totals: {
      inputTokens: 29_507_217, outputTokens: 119_894,
      cacheReadTokens: 29_122_759, cacheCreationTokens: 371_600,
      costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: false,
      linesAdded: 0, linesRemoved: 0, specialistRuns: 0, specialistCostUsd: 0,
    },
  },
  'statusbar-local': {
    sessionId: 'wb-2',
    totals: { ...NATIVE_TOKENS, costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: true, linesAdded: 210, linesRemoved: 45, specialistRuns: 0, specialistCostUsd: 0 },
  },
  'statusbar-metered': {
    sessionId: 'wb-2',
    totals: { ...NATIVE_TOKENS, costUsd: 1.37, anyPriced: true, anyUnpriced: false, anyFree: false, linesAdded: 210, linesRemoved: 45, specialistRuns: 0, specialistCostUsd: 0 },
  },
  'statusbar-unpriced': {
    sessionId: 'wb-2',
    totals: { ...NATIVE_TOKENS, costUsd: 0, anyPriced: false, anyUnpriced: true, anyFree: false, linesAdded: 210, linesRemoved: 45, specialistRuns: 0, specialistCostUsd: 0 },
  },
  // One edit too large to count.
  'usage-large-change': {
    sessionId: 'wb-2',
    totals: { ...NATIVE_TOKENS, costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: true, linesAdded: 210, linesRemoved: 45, specialistRuns: 0, specialistCostUsd: 0, largeChanges: 1 },
  },
  'statusbar-delegated': {
    sessionId: 'wb-2',
    totals: { ...NATIVE_TOKENS, costUsd: 0.61, anyPriced: true, anyUnpriced: true, anyFree: true, linesAdded: 480, linesRemoved: 96, specialistRuns: 3, specialistCostUsd: 0.61 },
  },
};

let cached: SerializedChatState | null = null;

/** The merged payload for all conversation fixtures, cached for the page load (scenario switches navigate). */
export function buildHydratePayload(): SerializedChatState {
  if (cached) return cached;

  let state: ChatState = new Map();

  // Sorted: glob key order is not guaranteed.
  const seed = seedRequested();
  const bubbleName = seed?.startsWith('bubbles-') ? seed.slice('bubbles-'.length) : null;
  const longTurns = seed?.startsWith('long-') ? Number(seed.slice('long-'.length)) : 0;
  const sources: Array<[name: string, raw: string, sessionId: string | undefined]> = Object.entries(convos)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, raw]) => {
      const name = path.split('/').pop()!.replace('.jsonl', '');
      // Readiness captures are an idle reopened history, without the default's unfinished turn (Stop).
      const phase = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('nativeStartup');
      const readiness = phase !== null && ['opening', 'connecting', 'failed', 'ready'].includes(phase);
      return [name, name === 'native' && readiness ? `${raw}\n{"type":"turn_complete"}` : raw, SESSION_FOR[name]];
    });
  if (longTurns > 0) {
    const targetIndex = sources.findIndex(([name]) => name === 'native');
    sources.splice(targetIndex >= 0 ? targetIndex : sources.length, targetIndex >= 0 ? 1 : 0, ['long', longConversation(longTurns), 'wb-2']);
  }
  if (bubbleName) {
    const raw = bubbleConvos[`./fixtures/bubbles/${bubbleName}.jsonl`];
    if (raw) {
      // `-cc` scenarios are Claude Code conversations replacing wb-1, never wb-2.
      const isCcQuestion = bubbleName.endsWith('-cc');
      const target = isCcQuestion ? 'claude-code' : 'native';
      const targetIndex = sources.findIndex(([name]) => name === target);
      sources.splice(targetIndex >= 0 ? targetIndex : sources.length, targetIndex >= 0 ? 1 : 0,
        [`bubbles-${bubbleName}`, raw.replace('__SHOOT_PICTURE__', shootPictureUrl), isCcQuestion ? 'wb-1' : 'wb-2']);
    } else {
      console.warn(`[workbench] no bubble-grouping fixture named "${bubbleName}"`);
    }
  }

  // A video 40% made, from the `media-jobs` fact.
  if (bubbleName === 'media-video-making') setMediaJobs('wb-2', [{ mediaId: VIDEO_IDS.making, state: 'making', progress: 0.4, etaSec: 120 }]);
  if (bubbleName === 'media-video-making-quiet') setMediaJobs('wb-2', [{ mediaId: VIDEO_IDS.making, state: 'making' }]);

  // `?limitResume=offer|waiting|missed`: the "continue when my limit resets" row, under wb-3 (the ChatGPT plan limit, with `?planLimit=1`).
  const limitPhase = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('limitResume');
  // 30 s past the minute, so the countdown reads the same however long the page takes to draw.
  if (limitPhase === 'offer' || limitPhase === 'waiting' || limitPhase === 'missed') setLimitResume('wb-3', { phase: limitPhase, resetsAt: Date.now() + 2 * 3_600_000 + 10 * 60_000 + 30_000 });

  for (const [name, raw, sessionId] of sources) {
    // `?seed=none`: empty, so a filmed loop starts with the user's first message.
    if (name === 'site' && seed === 'none') continue;
    if (!sessionId) {
      console.warn(`[workbench] conversation fixture "${name}" has no session mapping — skipped`);
      continue;
    }

    const { actions, error } = loadFixture(name, raw, sessionId, { includeStalled: stalledRequested(), includePlanLimit: planLimitRequested(), providerError: providerErrorRequested(), includeContextChain: typeof location !== 'undefined' && new URLSearchParams(location.search).get('contextChain') === '1', includeImports: typeof location !== 'undefined' && new URLSearchParams(location.search).get('contextImports') === '1', yours: typeof location !== 'undefined' ? new URLSearchParams(location.search).get('yours') : null });
    if (error) { console.warn(`[workbench] ${error}`); continue; }

    state = chatReducer(state, { type: 'SESSION_INIT', sessionId });
    for (const action of actions) {
      state = chatReducer(state, action);
      // So the mock's `specialists.interrupt` can flip the right record.
      if (action.type === 'SPECIALIST_RUN_CHANGED') RUNS.set(action.run.childId, action.run);
    }
  }

  // `?phoneBrowser=site
  // final
  // handoff`: the `browser-ask` fact, the only thing that draws the card on a phone.
  const phoneBrowser = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('phoneBrowser');
  const phonePrompts: Record<string, import('../../../shared/browser-types').BrowserPrompt> = {
    site: { kind: 'site', id: 'p1', host: 'reddit.com', allowAlways: true, message: 'Let the assistant click and type on reddit.com?' },
    final: { kind: 'final', id: 'p2', host: 'reddit.com', message: 'The assistant wants to click "Post reply" on reddit.com.' },
    handoff: { kind: 'handoff', id: 'p4', message: 'Please sign in to your Reddit account, then press I\'m done.' },
  };
  if (phoneBrowser && phonePrompts[phoneBrowser]) state = chatReducer(state, { type: 'BROWSER_ASK_CHANGED', sessionId: 'wb-1', prompt: phonePrompts[phoneBrowser] });

  // `?mediaAsk=approve
  // edit
  // chatgpt-only
  // no-provider
  // limit
  // approve-sound
  // approve-video
  // no-provider-sound`: the `media-ask` fact
  // (shared/media-types.ts).
  const mediaAsk = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('mediaAsk');
  const makers = [
    { id: 'nano-banana', label: 'Nano Banana 2.1', service: 'Google', priceUsd: 0.03, priceKnown: true, approximate: true },
    { id: 'gpt-image', label: 'GPT Image', service: 'OpenAI', priceUsd: 0.04, priceKnown: true, approximate: true },
    { id: 'flux', label: 'FLUX', service: 'OpenRouter', priceUsd: 0.025, priceKnown: true, approximate: false },
  ];
  const soundMakers = [
    { id: 'gemini-voice', label: 'Gemini voice', service: 'Google', priceUsd: 0.001, priceKnown: true, approximate: true },
    { id: 'openai-voice', label: 'GPT-4o mini voice', service: 'OpenAI', priceUsd: 0.004, priceKnown: true, approximate: true },
    { id: 'openrouter-voice', label: 'Gemini voice', service: 'OpenRouter', priceUsd: 0.001, priceKnown: true, approximate: true },
  ];
  const videoMakers = [
    { id: 'veo-fast', label: 'Google Veo 3.1 Fast', service: 'OpenRouter', priceUsd: 0.8, priceKnown: true, approximate: true },
    { id: 'veo-lite', label: 'Google Veo 3.1 Lite', service: 'OpenRouter', accountLabel: 'Work account', priceUsd: 0.4, priceKnown: true, approximate: true },
    { id: 'omni', label: 'Gemini Omni 1.2 Flash', service: 'Google', priceUsd: 0.56, priceKnown: true, approximate: true },
  ];
  const mediaAsks: Record<string, import('../../../shared/media-types').MediaAskFact> = {
    approve: { id: 'ma_wb1', kind: 'approve', media: 'picture', prompt: 'A quiet mountain valley at sunset, purple hills and a low orange sun', makers, makerId: 'nano-banana', shape: 'wide', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    edit: { id: 'ma_wb2', kind: 'approve', media: 'picture', prompt: 'Make the sky stormy and add rain', makers, makerId: 'nano-banana', edit: { name: 'cabin.png', mediaId: 'm_5e1f2a3b4c5d6e7f' }, limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'edit-outside': { id: 'ma_wb2o', kind: 'approve', media: 'picture', prompt: 'Make the sky stormy and add rain', makers, makerId: 'nano-banana', edit: { name: 'cabin.png', mediaId: 'm_5e1f2a3b4c5d6e7f', outside: true, folder: '/home/destin/Documents/Photos' }, limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'chatgpt-only': { id: 'ma_wb3', kind: 'chatgpt-only', media: 'picture', prompt: 'A quiet mountain valley at sunset', at: 0 },
    'no-provider': { id: 'ma_wb4', kind: 'no-provider', media: 'picture', prompt: 'A quiet mountain valley at sunset', at: 0 },
    'approve-sound': { id: 'ma_wb6', kind: 'approve', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', makers: soundMakers, makerId: 'gemini-voice', shape: 'voice Kore', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'approve-sound-openrouter': { id: 'ma_wb8', kind: 'approve', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', makers: soundMakers, makerId: 'openrouter-voice', shape: 'voice Kore', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'approve-video': { id: 'ma_wb9', kind: 'approve', media: 'video', prompt: 'A paper boat drifting down a rainy street', makers: videoMakers, makerId: 'veo-fast', shape: 'wide', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'no-provider-sound': { id: 'ma_wb7', kind: 'no-provider', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', at: 0 },
    limit: { id: 'ma_wb5', kind: 'limit', media: 'picture', prompt: 'A quiet mountain valley at sunset', limit: { spentUsd: 5, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
  };
  if (mediaAsk && mediaAsks[mediaAsk]) state = chatReducer(state, { type: 'MEDIA_ASK_CHANGED', sessionId: 'wb-1', ask: mediaAsks[mediaAsk] });

  const override = STATUSBAR_TOTALS_OVERRIDE[currentScenario() ?? 'default'];
  if (override) {
    const existing = state.get(override.sessionId);
    // SESSION_FOR stopped mapping wb-2 (already warned above).
    if (existing) state.set(override.sessionId, { ...existing, totals: override.totals });
  }

  // `?agyChat=uncached
  // cached`: wb-2 as Antigravity with a counted turn. No cache writes are reported.
  const agyChat = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('agyChat');
  const agyExisting = agyChat ? state.get('wb-2') : undefined;
  if (agyExisting) {
    state.set('wb-2', { ...agyExisting, totals: { ...NATIVE_TOKENS, cacheReadTokens: agyChat === 'cached' ? NATIVE_TOKENS.cacheReadTokens : 0, cacheCreationTokens: 0,
      costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: false, linesAdded: 0, linesRemoved: 0, specialistRuns: 0, specialistCostUsd: 0 },
      ...(agyChat === 'context' ? { sessionContext: AGY_SESSION_CONTEXT } : {}) });
  }

  // `?contextSize=medium
  // standard
  // capped
  // local
  // fixed`: the size record for the Context popup; holds 310k so
  // picking 250k asks first.
  const sizeParam = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('contextSize');
  const SIZES: Record<string, { window: number; used: number; size: NonNullable<import('../../../shared/types').SessionContext['contextSize']> }> = {
    medium: { window: 500_000, used: 310_000, size: { kind: 'chosen', mode: 'medium', capped: false } },
    standard: { window: 272_000, used: 120_000, size: { kind: 'chosen', mode: 'standard', capped: false } },
    capped: { window: 400_000, used: 310_000, size: { kind: 'chosen', mode: 'long', capped: true } },
    local: { window: 128_000, used: 41_000, size: { kind: 'local' } },
    fixed: { window: 200_000, used: 64_000, size: { kind: 'fixed' } },
  };
  const sized = sizeParam ? SIZES[sizeParam] : undefined;
  const wb2 = sized ? state.get('wb-2') : undefined;
  if (sized && wb2) {
    const base = wb2.sessionContext ?? { modelLabel: 'gpt-5.6-sol', summary: null } as any;
    // The ring reads the last turn's usage, so give it one matching this state.
    const turns = new Map(wb2.assistantTurns);
    const lastTurn = [...wb2.timeline].reverse().find((e: any) => e.kind === 'assistant-turn' && e.turnId) as any;
    const turn = lastTurn ? turns.get(lastTurn.turnId) : undefined;
    if (turn) turns.set(lastTurn.turnId, { ...turn, usage: { inputTokens: sized.used, outputTokens: 900, cacheReadTokens: 0, cacheCreationTokens: 0, contextLength: sized.window, contextUsedTokens: sized.used } });
    state.set('wb-2', { ...wb2, assistantTurns: turns, sessionContext: { ...base, contextWindowTokens: sized.window, contextSize: sized.size } });
  }

  // `?effort=medium
  // noOff
  // plain`: six levels plus Off; four and no Off (default High); no levels.
  const effortParam = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('effort');
  const EFFORTS: Record<string, NonNullable<import('../../../shared/types').SessionContext['effort']>> = {
    medium: { chosen: 'medium', levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], canTurnOff: true },
    noOff: { chosen: 'high', levels: ['low', 'medium', 'high', 'xhigh'], canTurnOff: false },
    plain: { chosen: 'auto', levels: [], canTurnOff: false },
  };
  const effort = effortParam ? EFFORTS[effortParam] : undefined;
  const wb2e = effort ? state.get('wb-2') : undefined;
  if (effort && wb2e) {
    const base = wb2e.sessionContext ?? { modelLabel: 'gpt-5.6-sol', summary: null } as any;
    state.set('wb-2', { ...wb2e, sessionContext: { ...base, effort } });
  }

  const wb1 = typeof location !== 'undefined' && new URLSearchParams(location.search).has('autoCompact') ? state.get('wb-1') : undefined;
  if (wb1) {
    const marker = { kind: 'system-marker' as const, marker: { id: 'auto-compact-demo', timestamp: Date.now() - 240_000, label: 'Compacted automatically · freed 322,740 tokens', variant: 'compact' as const, summary: 'You are building a study planner. The calendar view is finished; the reminder settings are next.' } };
    const lastUser = wb1.timeline.map((e) => e.kind).lastIndexOf('user');
    const at = lastUser > 0 ? lastUser : wb1.timeline.length;
    state.set('wb-1', { ...wb1, timeline: [...wb1.timeline.slice(0, at), marker, ...wb1.timeline.slice(at)] });
  }

  cached = serializeChatState(state);
  // `?controlFailure=compact
  // compact-summary
  // compact-interrupted
  // compact-detail
  // clear
  // clear-detail`. Added AFTER
  // serializing: serializeChatState leaves this card out.
  const cf = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('controlFailure');
  const CARDS: Record<string, { op: 'compact' | 'clear'; why?: 'summary-failed' | 'interrupted'; detail?: string }> = {
    compact: { op: 'compact' }, 'compact-summary': { op: 'compact', why: 'summary-failed' }, 'compact-interrupted': { op: 'compact', why: 'interrupted' },
    'compact-detail': { op: 'compact', detail: 'model unavailable' }, clear: { op: 'clear' }, 'clear-detail': { op: 'clear', detail: 'write failed' },
  };
  if (cf && CARDS[cf]) {
    const { op, ...rest } = CARDS[cf];
    cached = { sessions: cached.sessions.map(([id, ser]) => id !== 'wb-2' ? [id, ser] : [id, { ...ser, timeline: [...ser.timeline, { kind: 'control-failure' as const, id: `control-failure-${op}`, op, ...rest }] }]) };
  }
  return cached;
}
