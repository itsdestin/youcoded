// Builds the workbench's chat timelines by replaying conversation fixtures
// through the REAL chat reducer, then serializing the result into the payload
// App.tsx's `on.seedChat` subscriber hands to the reducer (CHAT_STATE_SEEDED).
//
// WHY a seed subscriber rather than dispatching into ChatProvider directly:
// `dispatch` lives inside <App/>'s provider tree, so nothing outside it can
// reach the reducer. (A real screen is filled from the computer's record,
// `session.open`; this seed is the workbench's own, and no real bridge has it —
// until one-core R5-2 it rode `on.chatHydrate`, the remote snapshot's channel.)
//
// This also satisfies spec §3.3's objection to hand-authored SerializedChatState:
// nothing here is hand-authored. The shape is produced by the reducer and the
// app's own serializer, so it cannot drift from what the app expects.
import { chatReducer } from '../../state/chat-reducer';
import { serializeChatState, type ChatState, type SerializedChatState } from '../../state/chat-types';
import { loadFixture } from './fixture-loader';
import { setMediaJobs } from '../../state/media-jobs-store';
import { VIDEO_IDS } from './fixtures/media/media-mock';
import type { SessionTotals } from '../../state/session-totals';
import type { ScenarioId } from './scenarios';
import { RUNS } from './specialist-runs';
import { AGY_SESSION_CONTEXT } from './fixtures/agy-session-context';
// Card #143 a: a picture the practice chat can really draw (react-markdown drops data: pictures), for `shoot chat/menu/image`.
import shootPictureUrl from '../../components/brand/app-icon-192.png';

// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const convos = import.meta.glob('./fixtures/conversations/*.jsonl', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

// Bubble-grouping scenarios (2026-09-02): short native-shaped conversations,
// one per grouping case, each replayed INTO wb-2 in place of `native` when the
// page is opened with `?seed=bubbles-<name>`. Kept out of the conversations
// glob so the default workbench (and every existing review plan) is untouched.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const bubbleConvos = import.meta.glob('./fixtures/bubbles/*.jsonl', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

/** Session ids must match the seeded SessionInfo rows (fixtures/sessions.ts) so
 *  each timeline lands on the session the strip is showing. A fixture with no
 *  mapping is skipped rather than dispatched into a session that does not exist. */
const SESSION_FOR: Record<string, string> = {
  'claude-code': 'wb-1',
  native: 'wb-2',
  // Sign in with ChatGPT (2026-09-04): wb-3 is bound to the ChatGPT plan's
  // catalog (fixtures/sessions.ts), and this is the conversation on it.
  chatgpt: 'wb-3',
  specialists: 'wb-11',
  // Landing-page embed (scenario=site): site.jsonl plays into the one session
  // that scenario seeds (fixtures/sessions.ts siteSessions), not wb-2.
  site: 'site-1',
};

/** `?stalled=1` replays the fixture's parked-turn line so the red
 *  "Provider may have stalled" card can be reviewed. OFF by default — see
 *  LoadOptions.includeStalled for why (it used to be on for every scenario).
 *  Guarded on `location` existing: this module is imported by a Node-environment
 *  unit test (tests/workbench-fixture-actions.test.ts), where there is no
 *  browser global and touching one would throw at import time. */
function stalledRequested(): boolean {
  if (typeof location === 'undefined') return false;
  return new URLSearchParams(location.search).get('stalled') === '1';
}

/** `?planLimit=1`: replay the chatgpt fixture's used-up-plan error (see
 *  LoadOptions.includePlanLimit). Same node-test guard as stalledRequested(). */
function planLimitRequested(): boolean | 'official' {
  if (typeof location === 'undefined') return false;
  const v = new URLSearchParams(location.search).get('planLimit');
  return v === 'official' ? 'official' : v === '1';
}

/** `?providerError=<case>`: replay one OpenRouter failure card on the native
 *  session (see LoadOptions.providerError). Same node-test guard as above. */
function providerErrorRequested(): string | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('providerError');
}

/** `?seed=long-<N>`: wb-2 holds N finished turns of very different heights (short answers, long ones, tool
 *  steps, code). WHY: the first-draw plan (state/first-draw-plan.ts) draws only the newest screens of a long
 *  conversation, so proving it cannot jump needs real layout over a long, uneven transcript
 *  (tests/journeys/first-draw-stability.json, scripts/first-draw-scroll-probe.mjs). Deterministic: no randomness. */
// WHY not exported: only this file uses it; an unused export pushes knip over its ceiling.
function longConversation(turns: number): string {
  const lines: string[] = [];
  for (let i = 0; i < turns; i++) {
    lines.push(JSON.stringify({ type: 'user_message', text: `Question ${i}: ${'please look at this part of the project and tell me what you find '.repeat(1 + (i % 4))}` }));
    // Sized like a real working conversation (a few hundred words and fenced code per answer), not a toy:
    // the point of the first-draw plan is the cost of drawing that much markdown and colouring that much code.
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

/** `?scenario=` reader, mirroring `stalledRequested()` above — same node-test
 *  guard, since this module is imported by workbench-fixture-actions.test.ts
 *  where `location` does not exist. */
function currentScenario(): ScenarioId | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('scenario') as ScenarioId | null;
}

// Task 9 (status-bar relevance review): the four native scenarios all target
// wb-2 — same session the 'native' fixture already hydrates — so the ONLY
// thing that has to change per scenario is its totals. Values are exactly the
// brief's table (task-9-brief.md Step 1), not invented here. Tokens repeat
// across statusbar-local/-metered/-unpriced (the "same tokens" note in the
// brief); statusbar-delegated additionally folds in 3 specialist runs.
const NATIVE_TOKENS = {
  inputTokens: 84_000, outputTokens: 3_200, cacheReadTokens: 61_000, cacheCreationTokens: 900,
} as const;

// Task 17: free and unpriced are now different things, so these four stopped
// saying what their names claim and are corrected here. 'statusbar-local' is a
// local engine (free, nothing unpriced); 'statusbar-unpriced' is metered with no
// published rate (NOT free); 'statusbar-delegated' is a free local parent whose
// every cent came from its metered specialists.
const STATUSBAR_TOTALS_OVERRIDE: Partial<Record<ScenarioId, { sessionId: string; totals: SessionTotals }>> = {
  // Added 2026-09-03. The Claude Code scenario used to need no totals, because
  // the bar read a CC session's tokens off the statusline fixture. It no longer
  // does — those numbers describe one request, not the session — so without an
  // entry here the CC sheet would simply lose In:/Out:/Cached:/Reuse.
  //
  // Magnitudes are a real session's shape (one of Destin's, 2026-09-03): input
  // is enormous next to output because every request re-sends the history, and
  // almost all of it is served from cache. costUsd stays 0/unpriced on purpose —
  // a Claude Code session's cost comes from the statusline's `cost.*` block,
  // which really does accumulate, and that fixture already supplies it.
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
  // A chat with one edit too large to count: the /usage card's lines total then says so.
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

/** The hydrate payload for every mapped conversation fixture, merged into one
 *  state the way a real multi-session snapshot arrives. Cached because the
 *  fixtures are static and the reducer replay is pure — `cached` lives for the
 *  lifetime of one page load, and a scenario switch is always a full
 *  navigation (WorkbenchToolbar's `reloadWith`), so it is never stale across
 *  scenarios despite being read once here. */
export function buildHydratePayload(): SerializedChatState {
  if (cached) return cached;

  let state: ChatState = new Map();

  // Sorted so the merge order is deterministic — import.meta.glob's key order is
  // not guaranteed, and a fixture's actions must not interleave with another's.
  // `?seed=bubbles-<name>` swaps wb-2's conversation for one bubble-grouping
  // scenario (see bubbleConvos above). Everything else loads as usual.
  const seed = seedRequested();
  const bubbleName = seed?.startsWith('bubbles-') ? seed.slice('bubbles-'.length) : null;
  const longTurns = seed?.startsWith('long-') ? Number(seed.slice('long-'.length)) : 0;
  const sources: Array<[name: string, raw: string, sessionId: string | undefined]> = Object.entries(convos)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, raw]) => {
      const name = path.split('/').pop()!.replace('.jsonl', '');
      // WHY: readiness captures are a reopened, idle history, not the default
      // native fixture's deliberately unfinished turn (which would show Stop).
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
      // WHY: the question review needs the same shared card on both transport
      // lanes; the CC fixture replaces wb-1, never masquerades as wb-2 native.
      // `-cc` scenarios (questions-cc, background-cc) are Claude Code conversations.
      const isCcQuestion = bubbleName.endsWith('-cc');
      const target = isCcQuestion ? 'claude-code' : 'native';
      const targetIndex = sources.findIndex(([name]) => name === target);
      sources.splice(targetIndex >= 0 ? targetIndex : sources.length, targetIndex >= 0 ? 1 : 0,
        [`bubbles-${bubbleName}`, raw.replace('__SHOOT_PICTURE__', shootPictureUrl), isCcQuestion ? 'wb-1' : 'wb-2']);
    } else {
      console.warn(`[workbench] no bubble-grouping fixture named "${bubbleName}"`);
    }
  }

  // Card #267 task 7: a video being made is told by the host's `media-jobs` fact, which the job card reads from its own store. The picture shows it 40% along.
  if (bubbleName === 'media-video-making') setMediaJobs('wb-2', [{ mediaId: VIDEO_IDS.making, state: 'making', progress: 0.4, etaSec: 120 }]);
  if (bubbleName === 'media-video-making-quiet') setMediaJobs('wb-2', [{ mediaId: VIDEO_IDS.making, state: 'making' }]);

  for (const [name, raw, sessionId] of sources) {
    // `?seed=none` (site scenario): leave the embed's conversation EMPTY so a
    // filmed loop starts with the user's first message. Every landing-page loop
    // used to open on the same "plan my week" thread, which had nothing to do
    // with what the loop then showed (Destin, 2026-08-28 loop review).
    if (name === 'site' && seed === 'none') continue;
    if (!sessionId) {
      console.warn(`[workbench] conversation fixture "${name}" has no session mapping — skipped`);
      continue;
    }

    const { actions, error } = loadFixture(name, raw, sessionId, { includeStalled: stalledRequested(), includePlanLimit: planLimitRequested(), providerError: providerErrorRequested(), includeContextChain: typeof location !== 'undefined' && new URLSearchParams(location.search).get('contextChain') === '1' });
    if (error) { console.warn(`[workbench] ${error}`); continue; }

    state = chatReducer(state, { type: 'SESSION_INIT', sessionId });
    for (const action of actions) {
      state = chatReducer(state, action);
      // Specialists 1c: remember each declared run so the mock's stop action
      // can flip the right record (mock-shim.ts `specialists.interrupt`).
      if (action.type === 'SPECIALIST_RUN_CHANGED') RUNS.set(action.run.childId, action.run);
    }
  }

  // `?phoneBrowser=site|final|handoff` (card #205): the Browser's open card as the computer publishes it to a phone (session:live `browser-ask`).
  // A phone has no Browser of its own, so this fact is the only thing that draws the card there.
  const phoneBrowser = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('phoneBrowser');
  const phonePrompts: Record<string, import('../../../shared/browser-types').BrowserPrompt> = {
    site: { kind: 'site', id: 'p1', host: 'reddit.com', allowAlways: true, message: 'Let the assistant click and type on reddit.com?' },
    final: { kind: 'final', id: 'p2', host: 'reddit.com', message: 'The assistant wants to click "Post reply" on reddit.com.' },
    handoff: { kind: 'handoff', id: 'p4', message: 'Please sign in to your Reddit account, then press I\'m done.' },
  };
  if (phoneBrowser && phonePrompts[phoneBrowser]) state = chatReducer(state, { type: 'BROWSER_ASK_CHANGED', sessionId: 'wb-1', prompt: phonePrompts[phoneBrowser] });

  // `?mediaAsk=approve|edit|chatgpt-only|no-provider|limit|approve-sound|no-provider-sound` (card #267): the media money card as the computer publishes it (session:live `media-ask`).
  // The facts below are the real shape (shared/media-types.ts); the card is drawn from them exactly as in the app.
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
  const mediaAsks: Record<string, import('../../../shared/media-types').MediaAskFact> = {
    approve: { id: 'ma_wb1', kind: 'approve', media: 'picture', prompt: 'A quiet mountain valley at sunset, purple hills and a low orange sun', makers, makerId: 'nano-banana', shape: 'wide', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    edit: { id: 'ma_wb2', kind: 'approve', media: 'picture', prompt: 'Make the sky stormy and add rain', makers, makerId: 'nano-banana', edit: { name: 'cabin.png', mediaId: 'm_5e1f2a3b4c5d6e7f' }, limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'edit-outside': { id: 'ma_wb2o', kind: 'approve', media: 'picture', prompt: 'Make the sky stormy and add rain', makers, makerId: 'nano-banana', edit: { name: 'cabin.png', mediaId: 'm_5e1f2a3b4c5d6e7f', outside: true, folder: '/home/destin/Documents/Photos' }, limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'chatgpt-only': { id: 'ma_wb3', kind: 'chatgpt-only', media: 'picture', prompt: 'A quiet mountain valley at sunset', at: 0 },
    'no-provider': { id: 'ma_wb4', kind: 'no-provider', media: 'picture', prompt: 'A quiet mountain valley at sunset', at: 0 },
    // Card #267 task 8: the same card for a sound (makers are the sound makers; the request is the text to be spoken), and its two notices.
    'approve-sound': { id: 'ma_wb6', kind: 'approve', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', makers: soundMakers, makerId: 'gemini-voice', shape: 'voice Kore', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'approve-sound-openrouter': { id: 'ma_wb8', kind: 'approve', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', makers: soundMakers, makerId: 'openrouter-voice', shape: 'voice Kore', limit: { spentUsd: 0, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
    'no-provider-sound': { id: 'ma_wb7', kind: 'no-provider', media: 'sound', prompt: 'Rain on a tin roof, soft and slow.', at: 0 },
    limit: { id: 'ma_wb5', kind: 'limit', media: 'picture', prompt: 'A quiet mountain valley at sunset', limit: { spentUsd: 5, limitUsd: 5, options: [10, 15, 20, 25, 30] }, at: 0 },
  };
  if (mediaAsk && mediaAsks[mediaAsk]) state = chatReducer(state, { type: 'MEDIA_ASK_CHANGED', sessionId: 'wb-1', ask: mediaAsks[mediaAsk] });

  const override = STATUSBAR_TOTALS_OVERRIDE[currentScenario() ?? 'default'];
  if (override) {
    const existing = state.get(override.sessionId);
    // Guard rather than throw: a missing session here means SESSION_FOR above
    // stopped mapping wb-2, which would already have warned loudly — this just
    // avoids compounding that with a second failure.
    if (existing) state.set(override.sessionId, { ...existing, totals: override.totals });
  }

  // `?agyChat=uncached|cached`: wb-2 is an Antigravity chat (fixtures/sessions.ts) with one turn counted, so /usage shows its numbers
  // without and with a cache line. Antigravity reports no cache writes.
  const agyChat = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('agyChat');
  const agyExisting = agyChat ? state.get('wb-2') : undefined;
  if (agyExisting) {
    state.set('wb-2', { ...agyExisting, totals: { ...NATIVE_TOKENS, cacheReadTokens: agyChat === 'cached' ? NATIVE_TOKENS.cacheReadTokens : 0, cacheCreationTokens: 0,
      costUsd: 0, anyPriced: false, anyUnpriced: false, anyFree: false, linesAdded: 0, linesRemoved: 0, specialistRuns: 0, specialistCostUsd: 0 },
      // `?agyChat=context`: the record an Antigravity chat publishes, for the chat/session-context#antigravity screens.
      ...(agyChat === 'context' ? { sessionContext: AGY_SESSION_CONTEXT } : {}) });
  }

  // `?contextSize=medium|standard|capped|local|fixed` (card #342): the practice native chat's size
  // record as the host publishes it, so the Context popup can be photographed in each state. It
  // holds 310k (more than 250k on purpose, so picking 250k asks first, as in the approved design).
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
    // The status bar's numbers come from the last finished turn's usage, so the practice
    // chat's last turn is given one matching this state (the popup's ring reads the same).
    const turns = new Map(wb2.assistantTurns);
    const lastTurn = [...wb2.timeline].reverse().find((e: any) => e.kind === 'assistant-turn' && e.turnId) as any;
    const turn = lastTurn ? turns.get(lastTurn.turnId) : undefined;
    if (turn) turns.set(lastTurn.turnId, { ...turn, usage: { inputTokens: sized.used, outputTokens: 900, cacheReadTokens: 0, cacheCreationTokens: 0, contextLength: sized.window, contextUsedTokens: sized.used } });
    state.set('wb-2', { ...wb2, assistantTurns: turns, sessionContext: { ...base, contextWindowTokens: sized.window, contextSize: sized.size } });
  }

  // `?effort=medium|noOff|plain` (the picker's Effort row for a built-in chat): the practice native chat's
  // record as the host publishes it. `medium`: the widest row any model has (six levels plus Off), medium chosen.
  // `noOff`: four levels and no Off switch, a new chat showing its default (High). `plain`: a model with no level choice.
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

  // `?autoCompact=` also puts an automatic-compaction divider in the practice Claude Code chat, above its last message.
  const wb1 = typeof location !== 'undefined' && new URLSearchParams(location.search).has('autoCompact') ? state.get('wb-1') : undefined;
  if (wb1) {
    const marker = { kind: 'system-marker' as const, marker: { id: 'auto-compact-demo', timestamp: Date.now() - 240_000, label: 'Compacted automatically · freed 322,740 tokens', variant: 'compact' as const, summary: 'You are building a study planner. The calendar view is finished; the reminder settings are next.' } };
    const lastUser = wb1.timeline.map((e) => e.kind).lastIndexOf('user');
    const at = lastUser > 0 ? lastUser : wb1.timeline.length;
    state.set('wb-1', { ...wb1, timeline: [...wb1.timeline.slice(0, at), marker, ...wb1.timeline.slice(at)] });
  }

  cached = serializeChatState(state);
  // `?controlFailure=compact|compact-summary|compact-interrupted|compact-detail|clear|clear-detail` (waiting-notice T4): the red "Couldn't
  // compact / clear" card in the practice native chat. WHY added AFTER serialising: the card is on-screen only and serializeChatState
  // deliberately leaves it out, so the one place a picture can put it there is the finished copy handed to the screen.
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
