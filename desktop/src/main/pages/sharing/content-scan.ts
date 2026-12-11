// What must not leave this computer inside a shared page (pages sharing task 4, design 2.2).
//
// Two tiers, so the person is never nagged about harmless things and never allowed to share a key:
//  - blocked: key and token shapes, `Authorization:` literals, URLs with a token / signed query string.
//    There is no "share anyway".
//  - asked: the person's home path or computer user name, their GitHub name, email addresses, long
//    digit runs (phone / account numbers) and private-network addresses. Listed so they can keep or fix.
// Findings never carry the matched text (it may BE the secret); they name the kind, file and line.
import { findSecretShapes, makeLineFinder } from '../../secret-shapes';

type ScanTier = 'blocked' | 'asked';
export interface ScanFinding { tier: ScanTier; kind: string; file: string; line: number }
export interface ScanContext { homeDir?: string; osUser?: string; githubLogin?: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const BLOCKED_PATTERNS: Array<[string, RegExp]> = [
  // WHY (?:["']\s*)? and not ["']?\s*: two adjacent \s* made a long run of spaces quadratic (review 1, finding 4).
  ['authorization-header', /\bauthorization\s*[:=]\s*(?:["']\s*)?\S{6,}/gi],
  // https://user:password@host. WHY blocked: it is a login in the address (review 1, finding 5). Bounded parts, so a
  // long run of "http://a:" cannot be rescanned from every start.
  ['credentials-in-url', /\bhttps?:\/\/[^\s\/@:"'<>]{1,64}:[^\s\/@"'<>]{1,128}@[A-Za-z0-9[]/gi],
  // A URL whose query carries a token, key or signature. WHY a list, not "any query": ordinary
  // links have queries; these names are the ones that hold a credential.
  ['token-in-url', /[?&](?:token|access_token|api_key|apikey|secret|signature|x-amz-signature|sig|auth)=[^&\s"'<>]{4,}/gi],
];

const ASKED_PATTERNS: Array<[string, RegExp]> = [
  // WHY the lookbehind and the 64 cap: without them a multi-megabyte run of letters is rescanned from every
  // position (quadratic), which froze the scan on a large file.
  ['email-address', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g],
  // Nine or more digits in a row (account numbers), or a phone number shape. Dates (2026-12-10) are shorter.
  ['long-number', /(?<!\d)(?<!\d\.)\d{9,}(?!\d)(?!\.\d)/g],
  ['phone-number', /(?<!\d)\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/g],
  // 192.168.x.x, 10.x.x.x, 172.16-31.x.x, and the Tailscale range 100.64-127.x.x.
  ['private-network-address', /(?<![\d.])(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\d.])/g],
];

/** Home folder in any spelling: /Users/sam, C:\Users\Sam, /home/sam, plus the exact homeDir given. */
function homePatterns(ctx: ScanContext): Array<[string, RegExp]> {
  const out: Array<[string, RegExp]> = [];
  const user = ctx.osUser && ctx.osUser.length >= 3 ? escapeRe(ctx.osUser) : null;
  if (user) {
    out.push(['home-path', new RegExp(String.raw`(?:/Users/|/home/|[A-Za-z]:[\\/]+Users[\\/]+)${user}(?![A-Za-z0-9_-])`, 'gi')]);
    out.push(['computer-user-name', new RegExp(String.raw`(?<![A-Za-z0-9_-])${user}(?![A-Za-z0-9_-])`, 'gi')]);
  }
  if (ctx.homeDir && ctx.homeDir.length > 3) {
    const fwd = ctx.homeDir.replace(/\\/g, '/');
    out.push(['home-path', new RegExp(escapeRe(ctx.homeDir) + '|' + escapeRe(fwd), 'gi')]);
  }
  if (ctx.githubLogin && ctx.githubLogin.length >= 3) {
    out.push(['github-name', new RegExp(String.raw`(?<![A-Za-z0-9_-])${escapeRe(ctx.githubLogin)}(?![A-Za-z0-9_-])`, 'gi')]);
  }
  return out;
}

/** Scan one text. `file` is only the label carried into the findings. */
export function scanText(text: string, file: string, ctx: ScanContext = {}): ScanFinding[] {
  const out: ScanFinding[] = [];
  const lineAt = makeLineFinder(text);
  for (const h of findSecretShapes(text)) out.push({ tier: 'blocked', kind: 'key-or-token', file, line: h.line });
  for (const [kind, re] of BLOCKED_PATTERNS) for (const m of text.matchAll(re)) out.push({ tier: 'blocked', kind, file, line: lineAt(m.index ?? 0) });
  for (const [kind, re] of [...ASKED_PATTERNS, ...homePatterns(ctx)]) {
    for (const m of text.matchAll(re)) out.push({ tier: 'asked', kind, file, line: lineAt(m.index ?? 0) });
  }
  // One finding per (tier, kind, file, line): a line with the user name twice is one thing to look at.
  const seen = new Set<string>();
  return out.filter((f) => { const k = `${f.tier}|${f.kind}|${f.file}|${f.line}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Every string (and key name) inside a JSON value, as one text per leaf with its path as the label. */
export function scanJson(value: unknown, file: string, ctx: ScanContext = {}): ScanFinding[] {
  const out: ScanFinding[] = [];
  const walk = (v: unknown, where: string) => {
    if (typeof v === 'string') { for (const f of scanText(v, where, ctx)) out.push({ ...f, line: 1 }); }
    else if (typeof v === 'number' && Number.isFinite(v)) { for (const f of scanText(String(Math.trunc(Math.abs(v))), where, ctx)) out.push({ ...f, line: 1 }); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        // WHY the key too: {"jane@example.com": 5} leaks as surely as a value.
        for (const f of scanText(k, `${where}.${k}`, ctx)) out.push({ ...f, line: 1 });
        walk(x, `${where}.${k}`);
      }
    }
  };
  walk(value, file);
  return out;
}
