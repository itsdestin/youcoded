// The one list of "this looks like a key or token" shapes (pages sharing task 2, design 2.2).
//
// WHY one module: these regexes used to be private constants in dev-tools.ts, used only to redact
// bug reports. The page-sharing scanner needs the same shapes to BLOCK a share that contains a key,
// and two copies would drift. redactLog (dev-tools.ts) and the scanner both call this file; a test
// pins that they see the same shapes.

// Each shape is a prefix + a long unguessable body, so a false positive on ordinary text is very
// unlikely. Order matters: the specific shapes run before the generic `sk-` one.
// Moved from dev-tools.ts unchanged (security hardening 2026-10-30, secrets audit F8).
export const SECRET_SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/gh[opsu]_[A-Za-z0-9]{20,}/g, '[REDACTED-GH-TOKEN]'],
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, '[REDACTED-ANTHROPIC-KEY]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED-GH-TOKEN]'],
  [/sk-or-[A-Za-z0-9_-]{16,}/g, '[REDACTED-OPENROUTER-KEY]'],
  [/sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED-API-KEY]'],
  [/AIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-GOOGLE-KEY]'],
  [/xox[abprsoe]-[A-Za-z0-9-]{10,}/g, '[REDACTED-SLACK-TOKEN]'],
  [/xapp-[A-Za-z0-9-]{10,}/g, '[REDACTED-SLACK-TOKEN]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED-AWS-KEY]'],
  [/access-(?:sandbox|development|production)-[0-9a-fA-F-]{20,}/g, '[REDACTED-PLAID-TOKEN]'],
  // WHY the lookbehind and the {8,2000} bounds (review 1, finding 4): "eyJ" repeated made the unbounded version
  // rescan to the end from every "eyJ" (quadratic: 60 KB took 1.3 s). Now only a run's first "eyJ" can start a match.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,2000}/g, '[REDACTED-JWT]'],
  // Review 1, finding 5. Every shape is a prefix plus a long body, with a lookbehind so a word that merely ends in
  // the prefix ("risk_live_...") is not caught, and bounded so hostile text cannot make a scan quadratic.
  // A PEM private key: the header, then the base64 body up to (and including) the END line, so a bug report never
  // keeps the key body. The body class excludes a run of five dashes so it stops at the END marker.
  [/-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----(?:[A-Za-z0-9+\/=\s:,.]|-(?!-{4})){0,20000}(?:-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----)?/g, '[REDACTED-PRIVATE-KEY]'],
  [/(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,200}/g, '[REDACTED-STRIPE-KEY]'],
  [/(?<![A-Za-z0-9])whsec_[A-Za-z0-9]{24,200}/g, '[REDACTED-STRIPE-KEY]'],
  [/(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,200}\.[A-Za-z0-9_-]{16,200}/g, '[REDACTED-SENDGRID-KEY]'],
  [/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/g, '[REDACTED-NPM-TOKEN]'],
  [/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,200}/g, '[REDACTED-GITLAB-TOKEN]'],
  [/(Bearer\s+)[A-Za-z0-9._~+\/=-]{16,}/gi, '$1[REDACTED-TOKEN]'],
];

export interface SecretHit {
  /** The redaction label, e.g. "[REDACTED-GH-TOKEN]": what kind of key it looks like. */
  label: string;
  index: number;
  /** 1-based line of the match in the text. */
  line: number;
}

/**
 * Line number of a character index, in O(log n) after one pass.
 * WHY (review 1, finding 4): counting newlines from the start for every match took 27 s for 100,000 matches.
 */
export function makeLineFinder(text: string): (index: number) => number {
  let starts: number[] | null = null; // indexes of every "\n", built on the first question only
  return (index) => {
    if (!starts) { starts = []; for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i); }
    // number of newlines strictly before `index`, by binary search
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < index) lo = mid + 1; else hi = mid; }
    return lo + 1;
  };
}

/** Where the text holds a key-shaped string. Never returns the secret itself. */
export function findSecretShapes(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lineOf = makeLineFinder(text);
  for (const [re, label] of SECRET_SHAPES) {
    // WHY new RegExp: the shared regexes are global; matchAll clones, but be explicit that no
    // lastIndex state is ever shared between callers.
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const index = m.index ?? 0;
      hits.push({ label: label.replace('$1', ''), index, line: lineOf(index) });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

/** The redaction used for bug reports: every shape replaced by its label. */
export function redactSecretShapes(text: string): string {
  let out = text;
  for (const [re, label] of SECRET_SHAPES) out = out.replace(re, label);
  return out;
}
