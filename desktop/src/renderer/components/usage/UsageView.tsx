// The usage view (design 2026-09-29, round 2; card #231). ONE account at a time: its limits now, then two strips
// on one timeline (how full the plan window was, a drop being a reset, above what was used in each slot), then
// what each model used. One component, drawn in the status-bar popup and at the foot of Cloud providers, so the
// two can never disagree.
import { useMemo, useState } from 'react';
import { AnchorTip, Button, EmptyState, ErrorState, LoadingState, SegmentedTabs, Tooltip } from '../ui';
import { PlanWindows, type PlanUsage } from '../plan-windows';
import { OPENROUTER_CREDITS_URL } from '../../../shared/provider-types';
import { CHATGPT_MANAGE_USAGE_LINK } from '../../../shared/chatgpt-types';
import type { LimitSeries, UsageAccounts, UsageHistory, UsageProviderId, UsageSlot } from '../../../shared/usage-types';
import { announceFailed } from '../../utils/announce';
import { ChatGptExtras, UsageLine } from './ChatGptExtras';
import { formatTokenCount, formatUsd, modelRows, slotsFor, type UsageRange } from './usage-format';
import { useUsageAccounts, useUsageHistory } from './usage-live';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ORDER: UsageProviderId[] = ['claude-code', 'chatgpt', 'antigravity', 'openrouter', 'api', 'local'];
const NAME: Record<UsageProviderId, string> = {
  'claude-code': 'Claude Code',
  chatgpt: 'ChatGPT',
  antigravity: 'Antigravity',
  openrouter: 'OpenRouter',
  api: 'API keys',
  local: 'Local',
};
const SITE: Partial<Record<UsageProviderId, { url: string; label: string }>> = {
  'claude-code': { url: 'https://claude.ai/settings/usage', label: 'claude.ai ↗' },
  chatgpt: { url: CHATGPT_MANAGE_USAGE_LINK, label: 'chatgpt.com ↗' },
  openrouter: { url: OPENROUTER_CREDITS_URL, label: 'Add credit ↗' },
};
const RANGES = [
  { id: '24h', label: '24 hours' },
  { id: '2w', label: '2 weeks' },
  { id: '3m', label: '3 months' },
] as const;

const INFO = (
  <>
    <p>
      <strong>Tokens</strong> are how AI providers measure work, about three quarters of a word each. Every step
      your assistant takes re-reads the conversation so far, so long chats add up fast.
    </p>
    <p>
      The top line is how full your plan's limit was; it drops when the limit resets. The bars under it are what
      was used in each hour or day.
    </p>
    <p>A dollar figure on a plan is an estimate of pay-per-use prices, not a charge.</p>
    <p>Kept for 90 days, on this computer only.</p>
  </>
);

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

function slotLabel(start: number, range: UsageRange): string {
  const d = new Date(start);
  return range === '24h'
    ? d.toLocaleTimeString(undefined, { hour: 'numeric' })
    : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function windowsFor(accounts: UsageAccounts | null, account: UsageProviderId): Array<{ name?: string; usage: PlanUsage }> {
  if (account === 'claude-code' && accounts?.claude) return [{ usage: accounts.claude }];
  if (account === 'chatgpt' && accounts?.chatgpt?.windows) return [{ usage: accounts.chatgpt.windows }];
  if (account === 'antigravity') return (accounts?.antigravity ?? []).map((g) => ({ name: g.name, usage: g }));
  return [];
}

/** An account gets a tab when it has something to show: a live limit or balance, or recorded work. */
function accountsPresent(history: UsageHistory, accounts: UsageAccounts | null): UsageProviderId[] {
  const used = new Set<UsageProviderId>();
  for (const s of [...history.days, ...history.hours]) for (const e of s.entries) used.add(e.provider);
  return ORDER.filter((p) => used.has(p)
    || windowsFor(accounts, p).length > 0
    || (p === 'chatgpt' && !!accounts?.chatgpt)
    || (p === 'openrouter' && !!accounts?.openrouter));
}

/** `initial` picks the account it opens on (the popup passes the current chat's); `onManage` adds the
 *  "Manage accounts" button. */
export function UsageView({ initial, initialRange, onManage }: {
  initial?: UsageProviderId; initialRange?: UsageRange; onManage?: () => void;
}) {
  const { history, failed, retry } = useUsageHistory();
  const accounts = useUsageAccounts();
  const present = useMemo(() => {
    const found = history ? accountsPresent(history, accounts) : [];
    // The chat that was clicked from keeps its tab even with nothing counted, so it never opens on another account.
    return initial && found.length && !found.includes(initial) ? ORDER.filter((p) => p === initial || found.includes(p)) : found;
  }, [history, accounts, initial]);
  const [picked, setPicked] = useState<UsageProviderId | null>(initial ?? null);
  const account = picked && present.includes(picked) ? picked : present[0];

  // Every state keeps these: the chip used to lead to the website, so it must never end at a blank window.
  const links = <Links account={account ?? initial} onManage={onManage} />;
  if (failed) {
    return (
      <div className="space-y-3">
        <ErrorState mode="recoverable" message="Your usage totals couldn't be read." onRetry={retry} />
        {links}
      </div>
    );
  }
  if (!history || (!account && (history.stillReading || !accounts))) return <LoadingState what="usage" />;
  if (!account) {
    return (
      <div className="space-y-3">
        <EmptyState message="No usage yet. Counting from today." />
        {links}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        {/* Six accounts do not fit one line on a narrow window. */}
        <SegmentedTabs
          snug
          className="flex-wrap min-w-0"
          tabs={present.map((p) => ({ id: p, label: NAME[p] }))}
          value={account}
          onChange={(id) => setPicked(id as UsageProviderId)}
          aria-label="Account"
        />
        <AnchorTip label="About these numbers" title="About these numbers">{INFO}</AnchorTip>
      </div>

      <AccountBody key={account} account={account} history={history} accounts={accounts} initialRange={initialRange} />

      {history.stillReading && account === 'claude-code' && (
        <LoadingState variant="inline" verb="Still reading" what="Claude Code's records" />
      )}

      {links}
    </div>
  );
}

/** The account's website and, in the popup, the way to the accounts page. */
function Links({ account, onManage }: { account?: UsageProviderId; onManage?: () => void }) {
  const site = account && SITE[account];
  if (!site && !onManage) return null;
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {site && (
        <Button variant="secondary" size="sm"
          onClick={() => void Promise.resolve(window.claude.shell.openExternal(site.url)).catch((e) => announceFailed('open the browser', e))}>
          {site.label}
        </Button>
      )}
      {onManage && <Button variant="secondary" size="sm" onClick={onManage}>Manage accounts</Button>}
    </div>
  );
}

function AccountBody({ account, history, accounts, initialRange }: {
  account: UsageProviderId; history: UsageHistory; accounts: UsageAccounts | null; initialRange?: UsageRange;
}) {
  const [range, setRange] = useState<UsageRange>(initialRange ?? '2w');
  const billed = account === 'openrouter' || account === 'api';
  const plan = account === 'claude-code' || account === 'chatgpt';
  const slots = useMemo(() => slotsFor(history, account, range), [history, account, range]);
  const models = useMemo(() => modelRows(slots, billed), [slots, billed]);
  const tokens = models.reduce((n, m) => n + m.tokens, 0);
  const usd = models.reduce((n, m) => n + (m.usd ?? 0), 0);
  const unpriced = models.some((m) => m.unpriced);
  // Billed accounts chart dollars, unless none of it has a price: a flat $0 chart would read as free.
  const money = billed && !(usd === 0 && unpriced);
  const limit = plan
    ? history.limits.find((l) => l.provider === account && l.window === (range === '24h' ? 'five_hour' : 'seven_day'))
    : undefined;
  // Claude Code's own records reach back before this computer started counting; everything else does not.
  const countedSince = account !== 'claude-code' && history.since > (slots[0]?.start ?? 0) ? history.since : null;

  return (
    <div className="space-y-3">
      {windowsFor(accounts, account).map((w) => (
        <div key={w.name ?? account} className="space-y-1">
          {w.name && <p className="text-xs text-fg">{w.name}</p>}
          <PlanWindows usage={w.usage} />
        </div>
      ))}
      {account === 'chatgpt' && <ChatGptExtras extras={accounts?.chatgpt} />}
      {account === 'openrouter' && accounts?.openrouter && (
        <UsageLine label={accounts.openrouter.limitedBy === 'key' ? "Left on this key's limit" : 'Credit left'}
          value={`$${accounts.openrouter.balanceUsd.toFixed(2)}`} />
      )}

      {/* The range sits on its own line, so it never reads as a second copy of the account tabs above. */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-edge-dim">
        <span className="text-xs font-medium text-fg">Over time</span>
        <SegmentedTabs tabs={RANGES} value={range} onChange={(id) => setRange(id as UsageRange)} aria-label="Time range" />
      </div>

      <Timeline slots={slots} range={range} limit={limit} money={money} />

      {models.length > 0 ? (
        <div className="space-y-1">
          {models.map((m) => (
            <div key={m.model} className="flex items-baseline gap-2 text-xs">
              <span className="flex-1 min-w-0 truncate text-fg">{m.model}</span>
              <span className="tabular-nums text-fg-2">
                {!billed ? formatTokenCount(m.tokens)
                  : m.usd === null ? `${formatTokenCount(m.tokens)} · price not listed`
                  : formatUsd(m.usd)}
              </span>
              <span className="w-9 text-right tabular-nums text-fg-muted">{tokens > 0 ? Math.round((m.tokens / tokens) * 100) : 0}%</span>
            </div>
          ))}
          <p className="text-2xs text-fg-muted pt-1">
            {billed && money
              ? `${formatUsd(usd)} spent · ${formatTokenCount(tokens)} tokens${unpriced ? ' · some had no listed price' : ''}`
              : plan && usd > 0
                ? `${formatTokenCount(tokens)} tokens · worth ≈ ${formatUsd(usd)} at pay-per-use prices (estimate)`
                : `${formatTokenCount(tokens)} tokens`}
          </p>
        </div>
      ) : (
        <p className="text-2xs text-fg-muted">Nothing used in this time.</p>
      )}
      {countedSince !== null && <p className="text-2xs text-fg-muted">Counting since {day(countedSince)}.</p>}
    </div>
  );
}

/** Two strips on one timeline (never two scales on one chart): the plan window's fill as a line, and what was
 *  used per slot as bars. Hovering a column names both numbers for that hour or day. */
function Timeline({ slots, range, limit, money }: {
  slots: UsageSlot[]; range: UsageRange; limit?: LimitSeries; money: boolean;
}) {
  if (slots.length === 0) return null;
  const span = range === '24h' ? HOUR : DAY;
  const t0 = slots[0].start;
  const t1 = slots[slots.length - 1].start + span;
  const values = slots.map((s) => s.entries.reduce((n, e) => n + (money ? e.costUsd ?? 0 : e.tokens), 0));
  const max = Math.max(...values, 0);
  // The fill already standing when the chart starts carries into it.
  const before = (limit?.points ?? []).filter((p) => p.t < t0).at(-1);
  const pts = [
    ...(before ? [{ t: t0, pct: before.pct }] : []),
    ...(limit?.points ?? []).filter((p) => p.t >= t0 && p.t <= t1),
  ];
  const x = (t: number) => ((t - t0) / (t1 - t0)) * 1000;
  // Each point holds its value until the next (a step line), so a reset reads as a straight drop, not a slope.
  let path = pts.map((p, i) => (i === 0 ? `M${x(p.t)},${100 - p.pct}` : `H${x(p.t)}V${100 - p.pct}`)).join('');
  if (pts.length) path += `H${x(Math.min(Date.now(), t1))}`;
  const pctAt = (t: number) => pts.filter((p) => p.t <= t).at(-1)?.pct ?? null;
  const windowName = range === '24h' ? '5-hour limit' : '7-day limit';
  const fmt = (v: number) => (money ? formatUsd(v) : formatTokenCount(v));

  return (
    <div>
      {pts.length > 0 && (
        <>
          <p className="flex justify-between text-2xs text-fg-muted"><span>{windowName}</span><span>100%</span></p>
          <svg viewBox="0 0 1000 100" preserveAspectRatio="none" className="w-full h-12 overflow-visible" aria-hidden>
            <line x1="0" x2="1000" y1="100" y2="100" stroke="var(--edge-dim)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <path d={path} fill="none" stroke="var(--fg-2)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          </svg>
        </>
      )}
      <p className={`flex justify-between text-2xs text-fg-muted ${pts.length ? 'mt-2' : ''}`}>
        <span>{money ? 'Spent' : 'Tokens'}</span><span>{fmt(max)}</span>
      </p>
      <div className="relative h-14 flex items-end gap-px" role="img"
        aria-label={`${money ? 'Spending' : 'Tokens'} per ${range === '24h' ? 'hour' : 'day'}, highest ${fmt(max)}`}>
        {slots.map((s, i) => {
          const pct = pctAt(s.start + span - 1);
          const tip = `${slotLabel(s.start, range)} · ${fmt(values[i])}${money ? '' : ' tokens'}${pct != null ? ` · ${windowName} ${pct}%` : ''}`;
          return (
            <Tooltip key={s.start} text={tip}>
              <div className="flex-1 h-full flex items-end group">
                <div
                  className="w-full rounded-t-sm bg-fg-muted/50 group-hover:bg-fg-2 transition-colors"
                  style={{ height: `${max > 0 ? Math.max(values[i] > 0 ? 3 : 0, (values[i] / max) * 100) : 0}%` }}
                />
              </div>
            </Tooltip>
          );
        })}
      </div>
      <p className="flex justify-between text-2xs text-fg-muted mt-1">
        <span>{slotLabel(t0, range)}</span>
        <span>Now</span>
      </p>
    </div>
  );
}
