// Workbench fake: practice usage and status-bar numbers.

// Task 9 (status-bar relevance review): 'statusbar-cc' is the ONLY scenario
// that needs a status:data fixture — it is the CC session, and CC's chips
// (5h/7d usage, cost/tokens/lines) read the statusline mock below instead of
// SessionTotals. Every other scenario (the 4 native ones, and everything that
// existed before this task) gets `null`, so `on.statusData`'s cb is simply
// never called for them — the exact same "nothing ever arrives" behavior the
// workbench had before this channel was wired at all. That keeps this change
// from touching any sheet outside the status-bar plan.
//
// Numbers here are the brief's linesAdded/linesRemoved/costUsd verbatim; the
// rest (tokens, cache, duration, usage %) are plausible fixture data made up
// for this dev-only mock, internally consistent (cacheReadTokens < inputTokens).
// The ChatGPT plan's two windows (Sign in with ChatGPT, 2026-09-04). Pushed for
// EVERY scenario — App only reads them for a session bound to a 'chatgpt'
// provider (wb-3), so Claude Code and OpenRouter sessions are untouched.
export function chatgptUsageFixture() {
  // `?chatgpt=free` draws the FREE plan instead of Plus. WHY it has to exist:
  // OpenAI's free plan reports ONE 30-day window and no 5-hour or 7-day one, so
  // the screens for it are a single chip and a single bar — a shape Destin
  // approved from a written description with no picture of it. Without this pin
  // the workbench, the review rig and the acceptance deck all show Plus, and the
  // first sight of the free screens would be the live walk on his own account.
  // Numbers match tests/fixtures/chatgpt/usage.free.json (a 30-day window, barely
  // used), with the reset four days into the window.
  if (chatgptPlanPin() === 'free') {
    return {
      other: [{ minutes: 43_200, utilization: 3, resets_at: new Date(Date.now() + 26 * 86_400_000).toISOString() }],
    };
  }
  return {
    five_hour: { utilization: 34, resets_at: new Date(Date.now() + 2 * 3_600_000 + 10 * 60_000).toISOString() },
    seven_day: { utilization: 12, resets_at: new Date(Date.now() + 5 * 86_400_000).toISOString() },
  };
}

/** The Antigravity plan's limits, as `agy usage --json` reads them. Groups, names and numbers are the recording's
 *  (tests/fixtures/agy/usage.json: Gemini 96% / 95% left → 4% / 5% used; the other group untouched, so no reset time); only the reset
 *  times move with the clock so the bars never read "resetting".
 *  Where they come from, as in the real app: main holds none at launch (no chat has run), so status:data carries none; the Antigravity card
 *  asks main for a reading when it opens signed in (providers.refreshAgyUsage below), and that answer is what it draws.
 *  `?agyUsage=none` = no reading comes (an older agy); `?agyUsage=limit` = the Gemini 5-hour limit used up;
 *  `?agyUsage=held` = numbers already on status:data at launch (a chat ran earlier). */
export function agyUsagePin(): string | null {
  return typeof location !== 'undefined' ? new URLSearchParams(location.search).get('agyUsage') : null;
}

export function agyUsageFixture() {
  const pin = agyUsagePin();
  if (pin === 'none') return null;
  const gemini = ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)'];
  return [
    { name: 'Gemini Models', models: gemini,
      five_hour: { utilization: pin === 'limit' ? 100 : 4, resets_at: new Date(Date.now() + 4 * 3_600_000 + 22 * 60_000).toISOString() },
      seven_day: { utilization: 5, resets_at: new Date(Date.now() + 4 * 86_400_000 + 3 * 3_600_000).toISOString() } },
    { name: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
      five_hour: { utilization: 0, resets_at: '' }, seven_day: { utilization: 0, resets_at: '' } },
  ];
}

/** `?openrouter=<state>` — what the OpenRouter key looks like to the card:
 *  verified | rejected | expired | wrong-type | unchecked | none. Absent = the
 *  fixture as it always was (no key reported), so no other deck's baseline
 *  moves. WHY a pin: the connection-trust review (2026-09-18) needs the same
 *  card shot with a live key, a dead key and an unreachable service. */
export function openrouterPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('openrouter')) || null;
}

/** The verdict a `?openrouter=` pin stands for, shaped as the real registry
 *  reports it. `none` has no key, so no verdict. */
export function openrouterHealth(pin: string): import('../../../../shared/provider-types').ProviderHealth | undefined {
  const checkedAt = Date.now() - 60_000;
  switch (pin) {
    case 'verified': return { verdict: 'verified', checkedAt };
    case 'unchecked': return { verdict: 'unchecked', checkedAt };
    case 'rejected': return { verdict: 'rejected', reason: 'openrouter-key-rejected', checkedAt };
    case 'expired': return { verdict: 'rejected', reason: 'openrouter-key-expired', expiresAt: new Date(Date.now() - 86_400_000).toISOString(), checkedAt };
    case 'wrong-type': return { verdict: 'rejected', reason: 'openrouter-wrong-key-type', checkedAt };
    default: return undefined;
  }
}

/** The `?chatgpt=` pin, read fresh so both the account state and the status:data
 *  usage fixture answer from the same URL. */
export function chatgptPlanPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('chatgpt')) || null;
}

/** Antigravity's first-use notice: already accepted, unless `?agyNotice=needed`. */
export const agyNotice = { done: false };

export const agyNoticeNeeded = () => !agyNotice.done && typeof location !== 'undefined' && new URLSearchParams(location.search).get('agyNotice') === 'needed';

export function statusBarFixtureFor(scenario: string): { usage: unknown; sessionStatsMap: Record<string, unknown> } | null {
  // Every other scenario used to return null here (no status:data push at all).
  // It now pushes an empty Claude side so the ChatGPT windows can ride along;
  // `usage: null` and an empty stats map leave those scenarios exactly as they were.
  // `?planUsage=1` puts the Claude plan's windows on status:data in any
  // scenario, so the Model Providers row can be reviewed with its bars.
  const planUsage = typeof location !== 'undefined' && new URLSearchParams(location.search).get('planUsage') === '1';
  if (scenario !== 'statusbar-cc') {
    return {
      usage: planUsage ? {
        five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString() },
        seven_day: { utilization: 61, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() },
      } : null,
      sessionStatsMap: {},
    };
  }
  return {
    usage: {
      five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString() },
      seven_day: { utilization: 61, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() },
    },
    sessionStatsMap: {
      'wb-1': {
        costUsd: 0.42,
        inputTokens: 48_000,
        outputTokens: 6_200,
        cacheReadTokens: 39_000,
        cacheCreationTokens: 1_200,
        contextTokens: 61_000,
        duration: 2_280,
        apiDuration: 340,
        linesAdded: 120,
        linesRemoved: 34,
      },
    },
  };
}
