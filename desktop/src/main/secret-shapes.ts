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
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED-JWT]'],
  [/(Bearer\s+)[A-Za-z0-9._~+\/=-]{16,}/gi, '$1[REDACTED-TOKEN]'],
];

export interface SecretHit {
  /** The redaction label, e.g. "[REDACTED-GH-TOKEN]": what kind of key it looks like. */
  label: string;
  index: number;
  /** 1-based line of the match in the text. */
  line: number;
}

/** Where the text holds a key-shaped string. Never returns the secret itself. */
export function findSecretShapes(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const [re, label] of SECRET_SHAPES) {
    // WHY new RegExp: the shared regexes are global; matchAll clones, but be explicit that no
    // lastIndex state is ever shared between callers.
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const index = m.index ?? 0;
      let line = 1;
      for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
      hits.push({ label: label.replace('$1', ''), index, line });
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
