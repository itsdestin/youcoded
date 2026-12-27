// The one check an automation passes before it is kept, whether a person made it here or another device sent it.
// The answer is a copy holding only known settings, in the order they arrived (the shared list compares them as text).
import type { StoredAutomation } from './automation-store';

type Rule = (v: unknown) => unknown;
const BAD = Symbol('bad');

const text = (max: number): Rule => (v) => (typeof v === 'string' && v.length <= max ? v : BAD);
const oneOf = (...all: string[]): Rule => (v) => (typeof v === 'string' && all.includes(v) ? v : BAD);
const bool: Rule = (v) => (typeof v === 'boolean' ? v : BAD);
const amount: Rule = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : BAD);
const orNull = (r: Rule): Rule => (v) => (v === null ? null : r(v));
const listOf = (r: Rule, max: number): Rule => (v) => {
  if (!Array.isArray(v) || v.length > max) return BAD;
  const out = v.map(r);
  return out.includes(BAD) ? BAD : out;
};
/** An object with these settings and no others; one named in `optional` may be missing. */
const shape = (rules: Record<string, Rule>, optional: string[] = []): Rule => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return BAD;
  const out: Record<string, unknown> = {};
  for (const [k, value] of Object.entries(v)) {
    if (!Object.hasOwn(rules, k) || value === undefined) continue;
    const clean = rules[k](value);
    if (clean === BAD) return BAD;
    out[k] = clean;
  }
  return Object.keys(rules).every((k) => optional.includes(k) || k in out) ? out : BAD;
};

const id: Rule = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : BAD);
const time: Rule = (v) => (typeof v === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? v : BAD);

const starts: Record<string, Rule> = {
  schedule: shape({ kind: oneOf('schedule'), every: oneOf('hour', 'day', 'weekday', 'week'), at: time, day: oneOf('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'), hours: (v) => (typeof v === 'number' && v >= 1 && v <= 168 ? v : BAD) }, ['at', 'day', 'hours']),
  event: shape({ kind: oneOf('event'), event: text(500) }),
  button: shape({ kind: oneOf('button'), label: text(500) }),
};

const job = shape({
  id,
  name: text(1000),
  instruction: text(100_000),
  links: listOf(shape({ kind: oneOf('page', 'project'), id: text(500), name: text(1000), icon: text(100) }, ['icon']), 200),
  start: (v) => starts[String((v as { kind?: unknown } | null)?.kind)]?.(v) ?? BAD,
  model: text(500),
  runsOn: (v) => ((v as { runtime?: unknown } | null)?.runtime === 'claude'
    ? shape({ runtime: oneOf('claude'), modelId: text(500) })(v)
    : shape({ runtime: oneOf('native'), providerId: text(500), modelId: text(500) })(v)),
  subscription: bool,
  tools: listOf(shape({
    id: text(200), label: text(1000), source: text(500), mode: oneOf('allow', 'ask'), exact: text(4000),
    kind: oneOf('page-read', 'page-write', 'folder', 'site', 'command', 'service'), change: bool,
  }, ['exact', 'kind', 'change']), 200),
  whenAsk: oneOf('wait', 'skip'),
  waitHours: orNull(amount),
  noAnswer: oneOf('skip', 'stop', 'fallback'),
  fallback: text(100_000),
  late: oneOf('run', 'skip', 'later', 'fallback'),
  lateAt: time,
  lateFallback: text(100_000),
  overlap: oneOf('skip-new', 'stop-old', 'both'),
  unlisted: shape({ sites: oneOf('never', 'ask'), commands: oneOf('never', 'ask') }),
  notify: shape({ needs: bool, news: bool, fails: bool }),
  maxRunsPerDay: orNull(amount),
  limit: orNull(amount),
  enabled: bool,
  offHere: text(1000),
}, ['runsOn', 'fallback', 'lateAt', 'lateFallback', 'maxRunsPerDay', 'limit', 'offHere']);

/** Null when any part of it is not something the app's own screens can make. */
export function checkJob(raw: unknown): StoredAutomation | null {
  const out = job(raw);
  return out === BAD ? null : (out as StoredAutomation);
}
