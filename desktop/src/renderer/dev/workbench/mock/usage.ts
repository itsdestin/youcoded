// Workbench fake: practice usage and status-bar numbers.

// Only 'statusbar-cc' gets Claude usage/cost data; others get none. Made-up but consistent numbers.
// The ChatGPT windows are pushed for every scenario; App reads them only for a 'chatgpt' session.
export function chatgptUsageFixture() {
  // `?chatgpt=free`: the free plan's single 30-day window (tests/fixtures/chatgpt/usage.free.json).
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

/** Antigravity's limits as `agy usage --json` reads them (tests/fixtures/agy/usage.json); reset times move with
 * the clock. Main holds none at launch; the card asks (refreshAgyUsage) when opened.
 * `?agyUsage=none
 * limit
 * held`. */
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

/** `?openrouter=verified
 * rejected
 * expired
 * wrong-type
 * unchecked
 * none`: the key's state; absent = none reported. */
export function openrouterPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('openrouter')) || null;
}

/** The verdict in the registry's shape; `none` has none. */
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

/** Read fresh so account state and usage agree. */
export function chatgptPlanPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('chatgpt')) || null;
}

/** `?agyNotice=needed` = not yet accepted. */
export const agyNotice = { done: false };

export const agyNoticeNeeded = () => !agyNotice.done && typeof location !== 'undefined' && new URLSearchParams(location.search).get('agyNotice') === 'needed';

export function statusBarFixtureFor(scenario: string): { usage: unknown; sessionStatsMap: Record<string, unknown> } | null {
  // `usage: null` and an empty stats map draw nothing for Claude. `?planUsage=1` shows the Claude windows in any
  // scenario.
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
