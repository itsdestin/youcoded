// Workbench fixture: the Money page (finance dashboard, design stage, 2026-10-05).
// Made-up companies and numbers: a mix of connected accounts and typed-in ones,
// so the layout can be judged against something realistic. Decisions: docs/archive/design/2026-10-05-finance-dashboard/.
import type { PageDocument } from '../../../../../shared/pages-types';

// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const raw = import.meta.glob('./money-page.html', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const MONEY_HTML = raw['./money-page.html'];

// WHY a pinned "today": every date below is relative to it, so screenshots of
// the mockup show the same late bill and the same stale account every day.
const TODAY = '2026-10-06';
const at = (daysAgo: number, hour = 12) => {
  const d = new Date(`${TODAY}T12:00:00`);
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};
const shift = (days: number) => {
  const d = new Date(`${TODAY}T12:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};

// A year of daily net worth climbing from about −$42k to today's figure, with
// small deterministic wobble (paydays, card swings) so the line looks lived-in.
function history(end: number): { d: string; v: number }[] {
  const out: { d: string; v: number }[] = [];
  const start = -42100;
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 365; i >= 1; i--) {
    const t = (365 - i) / 364;
    const wobble = (rand() - 0.5) * 900 + Math.sin(i / 14 * Math.PI) * 600;
    out.push({ d: shift(-i), v: Math.round(start + (end - start) * t + wobble * (i > 3 ? 1 : 0)) });
  }
  return out;
}

const accounts = [
  { id: 'bank-checking', kind: 'checking', name: 'Everyday checking', institution: 'Demo Community Bank', source: 'plaid', itemId: 'item-bank', balance: 2418.52, updatedAt: at(0) },
  { id: 'union-checking', kind: 'checking', name: 'Household checking', institution: 'Demo Credit Union', source: 'plaid', itemId: 'item-union', balance: 1105.2, updatedAt: at(0) },
  { id: 'invest-cash', kind: 'savings', name: 'Cash (earning interest)', institution: 'Demo Investments', source: 'plaid', itemId: 'item-invest', balance: 6240, updatedAt: at(0) },
  { id: 'invest-account', kind: 'investment', name: 'Individual investing', institution: 'Demo Investments', source: 'plaid', itemId: 'item-invest', balance: 18932.41, updatedAt: at(0) },
  { id: 'bank-card', kind: 'credit', name: 'Everyday card', institution: 'Demo Community Bank', source: 'plaid', itemId: 'item-bank', balance: 1284.11, limit: 5000, updatedAt: at(0),
    payment: { amount: 35, due: shift(-4), paid: shift(-4) } },
  { id: 'union-card', kind: 'credit', name: 'Household card', institution: 'Demo Credit Union', source: 'plaid', itemId: 'item-union', balance: 2940, limit: 8000, updatedAt: at(0),
    payment: { amount: 40, due: shift(15) } },
  { id: 'rewards-card', kind: 'credit', name: 'Rewards card', institution: 'Demo Investments', source: 'manual', balance: 3100, limit: 5000, updatedAt: at(1, 20),
    payment: { amount: 62, due: shift(9) } },
  { id: 'store-card', kind: 'credit', name: 'Store card', institution: 'Demo Retail Bank', source: 'plaid', itemId: 'item-store', balance: 820, limit: 1000, updatedAt: at(4),
    payment: { amount: 40, due: shift(-24) } },
  { id: 'auto-loan', kind: 'loan', name: 'Auto loan', institution: 'Demo Auto Finance', source: 'plaid', itemId: 'item-auto', balance: 14876.3, apr: 6.49, updatedAt: at(0),
    payment: { amount: 412, due: shift(12) } },
  { id: 'education-loan', kind: 'loan', name: 'Consolidated student loan', institution: 'Demo Education Finance', source: 'manual', balance: 22410, apr: 5.2, updatedAt: at(12, 18),
    payment: { amount: 286, due: shift(9) } },
  { id: 'student-loan', kind: 'loan', name: 'Federal student loans', institution: 'Demo Student Loans', source: 'manual', balance: 18250, apr: 4.99, updatedAt: at(2, 19),
    payment: { amount: 198, due: shift(22) } },
  { id: 'payment-plan', kind: 'bnpl', name: 'Laptop plan', institution: 'Demo Payment Plan', source: 'manual', balance: 345, left: 4, updatedAt: at(2, 19),
    payment: { amount: 86.25, due: shift(16), every: '2weeks' } },
];

const bills = [
  { id: 'mobile', provider: 'Demo Mobile', name: 'Demo Mobile', sub: 'phone', category: 'Phone & internet', amount: 25, due: shift(1) },
  { id: 'insurance', provider: 'Demo Insurance', name: 'Demo Insurance', sub: 'car insurance', category: 'Insurance', amount: 138, due: shift(6) },
];

// The banks as the page last heard from Plaid: Demo Retail Bank needs signing in again,
// which is what a real "ITEM_LOGIN_REQUIRED" answer looks like on the page.
const banks = {
  'item-bank': { name: 'Demo Community Bank', ok: true, error: null },
  'item-union': { name: 'Demo Credit Union', ok: true, error: null },
  'item-invest': { name: 'Demo Investments', ok: true, error: null },
  'item-auto': { name: 'Demo Auto Finance', ok: true, error: null },
  'item-store': { name: 'Demo Retail Bank', ok: false, error: { code: 'ITEM_LOGIN_REQUIRED', message: 'Demo Retail Bank needs you to sign in again.', reconnect: true } },
};

// Four months of made-up purchases, so the spending chart, bills chart and found repeating payments have
// something to show: monthly subscriptions and insurance (found as bills), weekly groceries, takeout, fuel, shopping.
function purchases() {
  const out: Array<{ i: string; a: string; d: string; m: number; n: string; c: string; k: string; p: number }> = [];
  let n = 0, seed = 11;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const add = (daysAgo: number, m: number, name: string, c: string, k: string, a = 'bank-checking') => {
    if (daysAgo < 0) return;
    out.push({ i: `t${++n}`, a, d: shift(-daysAgo), m: Math.round(m * 100) / 100, n: name, c, k, p: 0 });
  };
  for (let mo = 0; mo < 4; mo++) {
    add(mo * 30 + 3, 15.49, 'Netflix', 'ENTERTAINMENT', 'ENTERTAINMENT_TV_AND_MOVIES', 'union-card');
    add(mo * 30 + 12, 11.99, 'Spotify', 'ENTERTAINMENT', 'ENTERTAINMENT_MUSIC_AND_AUDIO', 'bank-card');
    add(mo * 30 + 9, 25, 'Demo Mobile', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_TELEPHONE');
    add(mo * 30 + 18, 54 + rand() * 20, 'Demo Electric', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY');
  }
  for (let d = 1; d < 120; d += 7) add(d, 60 + rand() * 50, 'Safeway', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES', 'union-card');
  for (let d = 2; d < 120; d += 3 + Math.floor(rand() * 4)) add(d, 12 + rand() * 30, ['Chipotle', 'DoorDash', 'Starbucks', 'Taco Bell'][Math.floor(rand() * 4)], 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT', 'bank-card');
  for (let d = 4; d < 120; d += 9) add(d, 38 + rand() * 15, 'Shell', 'TRANSPORTATION', 'TRANSPORTATION_GAS', 'bank-card');
  for (let d = 6; d < 120; d += 11) add(d, 20 + rand() * 90, 'Amazon', 'GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES', 'union-card');
  for (let mo = 0; mo < 4; mo++) add(mo * 30 + 14, 400, 'Transfer to Demo Investments', 'TRANSFER_OUT', 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS');
  return out.sort((x, y) => (x.d < y.d ? -1 : 1));
}

const net = accounts.reduce((s, a) => s + (a.kind === 'credit' || a.kind === 'loan' ? -a.balance : a.balance), 0);

export const MONEY_PAGE: PageDocument = {
  id: 'page-money',
  name: 'Money',
  description: 'Every account, card, loan and bill in one place: net worth, limits, and what is due next.',
  icon: 'money',
  home: { kind: 'personal' },
  pinned: true,
  updatedAt: at(0),
  htmlStamp: 1791245000000,
  html: MONEY_HTML,
  data: {
    demoToday: TODAY,
    checkedAt: at(0),
    settings: { staleDays: 3, warnPct: 30, alertPct: 80 },
    accounts,
    bills,
    banks,
    tx: purchases(),
    history: [...history(Math.round(net)), { d: TODAY, v: Math.round(net) }],
  },
};
