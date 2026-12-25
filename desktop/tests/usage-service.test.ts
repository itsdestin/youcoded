// Usage view (card #231): what each kind of account records, once, and what the view is handed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UsageService, type UsageServiceDeps } from '../src/main/usage-service';

const NOW = new Date(2026, 11, 20, 12, 30, 0).getTime();
let dir: string;
let now = NOW;
let key: { key: string; baseUrl: string } | null;
let replies: Record<string, unknown>;
let cacheFile: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-svc-'));
  cacheFile = path.join(dir, '.usage-cache.json');
  now = NOW;
  key = null;
  replies = {};
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const fetchMock = vi.fn(async (url: any) => {
  const body = replies[String(url).split('/').pop()!];
  return { ok: body !== undefined, json: async () => body } as Response;
});

function service(over: Partial<UsageServiceDeps> = {}) {
  return new UsageService({
    dir,
    claudeProjectsDir: path.join(dir, 'projects'),
    claudeUsageCache: cacheFile,
    chatgpt: () => null,
    agyUsage: () => null,
    providers: async () => [],
    openRouterKey: async () => key,
    catalog: {
      listPrice: async (vendor, id) => (vendor === 'openai' && id === 'gpt-x' ? { label: 'GPT X', pricing: { in: 2, out: 10 } } : null),
      get: async () => [],
    },
    fetch: fetchMock as unknown as typeof fetch,
    now: () => now,
    ...over,
  });
}

let n = 0;
const turn = (usage: Record<string, unknown>, model?: string, uuid = `e${++n}`) => ({
  sessionId: 's', type: 'turn-complete' as const, uuid, timestamp: NOW,
  data: { ...(model ? { model } : {}), usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, ...usage } },
}) as any;
const today = async (s: UsageService) => (await s.history()).days.at(-1)!.entries;

describe('UsageService', () => {
  it('files each kind of account under its own name with the right money', async () => {
    const s = service();
    await s.noteSpent(turn({}, 'gpt-x'), { modelId: 'gpt-x', providerType: 'chatgpt' });
    await s.noteSpent(turn({ costUsd: 0.25 }, 'or-model'), { modelId: 'or-model', providerType: 'openrouter' });
    await s.noteSpent(turn({ costUsd: null }, 'mystery'), { modelId: 'mystery', providerType: 'anthropic' });
    await s.noteSpent(turn({ costUsd: null, free: true }, 'qwen'), { modelId: 'qwen', providerType: 'local-engine' });
    await s.noteSpent(turn({}, 'llama'), { modelId: 'llama', providerType: 'openai-compatible', runsHere: true });
    await s.noteSpent(turn({}), { modelId: 'Antigravity', providerType: 'antigravity' });
    const by = Object.fromEntries((await today(s)).map((e) => [e.model, e]));
    expect(by['GPT X']).toMatchObject({ provider: 'chatgpt', tokens: 1_000_000, costUsd: null, estimateUsd: 2 });
    expect(by['or-model']).toMatchObject({ provider: 'openrouter', costUsd: 0.25, estimateUsd: null });
    expect(by.mystery).toMatchObject({ provider: 'api', costUsd: null, unpriced: true });
    expect(by.qwen).toMatchObject({ provider: 'local', costUsd: null });
    expect(by.llama).toMatchObject({ provider: 'local', costUsd: null });
    expect(by.Antigravity).toMatchObject({ provider: 'antigravity', costUsd: null, estimateUsd: null });
  });

  it('counts stops, errors and summaries, and one event only once', async () => {
    const s = service();
    const who = { modelId: 'm', providerType: 'openrouter' };
    const once = turn({ costUsd: 1 }, 'm', 'same');
    await s.noteSpent(once, who);
    await s.noteSpent(once, who);
    for (const type of ['user-interrupt', 'session-error', 'compact-summary']) {
      await s.noteSpent({ ...turn({ costUsd: 1 }), type }, who);
    }
    await s.noteSpent({ ...turn({ costUsd: 1 }), type: 'assistant-thinking' }, who);
    expect(await today(s)).toEqual([expect.objectContaining({ model: 'm', tokens: 4_000_000, costUsd: 4 })]);
  });

  it('draws a plan window\u2019s line and its drop at the reset', async () => {
    fs.writeFileSync(cacheFile, JSON.stringify({ five_hour: { utilization: 40, resets_at: new Date(NOW + 3_600_000).toISOString() } }));
    const s = service();
    await s.history();
    now = NOW + 2 * 3_600_000;
    const line = (await s.history()).limits.find((l) => l.provider === 'claude-code')!;
    expect(line.points).toEqual([{ t: NOW, pct: 40 }, { t: NOW + 3_600_000, pct: 0 }]);
    // A window that has reset is no longer the plan's figure either.
    expect((await s.accounts()).claude).toBeUndefined();
  });

  it('shows the smaller of credit left and the key\u2019s own limit', async () => {
    key = { key: 'test-key-1234', baseUrl: 'https://openrouter.ai/api/v1' };
    replies = { credits: { data: { total_credits: 20, total_usage: 7.5 } }, key: { data: { limit_remaining: 3 } } };
    const s = service();
    expect((await s.accounts()).openrouter).toMatchObject({ balanceUsd: 3, limitedBy: 'key' });
  });

  it('asks again only after a few minutes or an OpenRouter reply', async () => {
    key = { key: 'test-key-1234', baseUrl: 'https://openrouter.ai/api/v1' };
    replies = { credits: { data: { total_credits: 20, total_usage: 7.5 } } };
    const s = service();
    fetchMock.mockClear();
    expect((await s.accounts()).openrouter).toMatchObject({ balanceUsd: 12.5, limitedBy: 'account' });
    await s.accounts();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await s.noteSpent(turn({ costUsd: 1 }, 'm'), { modelId: 'm', providerType: 'openrouter' });
    await s.accounts();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('never makes up a balance', async () => {
    key = { key: 'test-key-1234', baseUrl: 'https://openrouter.ai/api/v1' };
    const s = service();
    expect((await s.accounts()).openrouter).toBeUndefined();
    key = null;
    expect((await s.accounts()).openrouter).toBeUndefined();
  });

  it('says so when its totals cannot be read', async () => {
    fs.mkdirSync(path.join(dir, 'usage-history.json'));
    await expect(service().history()).rejects.toThrow();
  });

  it('comes back after a restart without counting anything twice', async () => {
    fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects', 'p', 'a.jsonl'), JSON.stringify({
      type: 'assistant', requestId: 'r', timestamp: new Date(NOW - 1000).toISOString(),
      message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 5, output_tokens: 5 } },
    }) + '\n');
    const s = service();
    await s.noteSpent(turn({ costUsd: 1 }, 'm'), { modelId: 'm', providerType: 'openrouter' });
    await today(s);
    await s.flush();
    const rows = await today(service());
    expect(rows.map((r) => [r.provider, r.tokens]).sort()).toEqual([['claude-code', 10], ['openrouter', 1_000_000]]);
  });
});

it('reads the view while a new model is counted during the name lookup', async () => {
  const who = { modelId: 'm', providerType: 'openrouter' };
  let late = false;
  const s: UsageService = service({
    catalog: {
      listPrice: async () => null,
      // A reply lands (or Claude Code's records are still being read) while names are looked up.
      get: async () => {
        if (!late) { late = true; await s.noteSpent(turn({ costUsd: 1 }, 'late'), who); }
        return [];
      },
    },
  });
  await s.noteSpent(turn({ costUsd: 1 }, 'first'), who);
  expect((await today(s)).map((e) => e.model)).toContain('first');
});
