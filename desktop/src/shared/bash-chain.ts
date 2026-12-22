// Joined-up shell commands (`cd app && npm test`) split into parts, so "Always allow" can remember and the engine can
// check each part on its own. In shared/ so the engine, the grant derivation (bash-grant-shapes) and the card agree.
//
// An ALLOWLIST splitter: plain words, quoted runs and && || ; | only; null for anything else (variables,
// substitutions, other redirects, backslashes, comments, `&`, new lines, groups). null = one opaque command,
// which only a word-for-word grant can cover.

import { spend, withinLimit, type Allowance } from './work-limit';

/** Most parts a chain may have before it is judged whole. */
const MAX_CHAIN_PARTS = 8;

// Harmless redirects removed from a part before it is judged; the same shapes the built-in read-only list accepts.
const HARMLESS_REDIRECT = /^(?:2>&1|1>\/dev\/null|2>\/dev\/null|>\/dev\/null)(?=[\s;|&]|$)/;

/** Split a command line into its parts, or null when it is not a plain chain of at least two parts. */
export const splitChain = (command: string, work?: Allowance): string[] | null => withinLimit(() => cutChain(command), () => null, work);

function cutChain(command: string): string[] | null {
  spend(2 * command.length);
  const parts: string[] = [];
  let current = '';
  // WHY kept apart: asking the text itself copies all of it each time, too slow for a long command.
  let spaced = false;
  let i = 0;
  const n = command.length;
  const push = (): boolean => {
    // No collapsing here: spaces inside quotes are part of a name. Unquoted runs are collapsed as appended.
    const text = current.trim();
    if (text === '') return false; // empty command around an operator: `; ls`, `ls &&`
    parts.push(text);
    current = '';
    spaced = false;
    return true;
  };
  while (i < n) {
    const c = command[i];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return null;
      const body = command.slice(i, close + 1);
      if (/[\n\r]/.test(body)) return null;
      current += body; spaced = false; i = close + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && command[j] !== '"') {
        // Inside double quotes the shell still expands $ ` and \ — text we cannot judge by eye.
        if (command[j] === '$' || command[j] === '`' || command[j] === '\\' || command[j] === '\n' || command[j] === '\r') return null;
        j++;
      }
      if (j >= n) return null;
      current += command.slice(i, j + 1); spaced = false; i = j + 1; continue;
    }
    // Operators.
    if (c === ';') { if (command[i + 1] === ';') return null; if (!push()) return null; i++; continue; }
    if (c === '|') {
      if (command[i + 1] === '&') return null; // `|&` also pipes errors: not one of ours
      if (!push()) return null;
      i += command[i + 1] === '|' ? 2 : 1;
      continue;
    }
    if (c === '&' && command[i + 1] === '&') { if (!push()) return null; i += 2; continue; }
    // Redirects: only the three harmless shapes, only after a space (so `a>b` is never one).
    if ((c === '2' || c === '1' || c === '>') && (i === 0 || command[i - 1] === ' ')) {
      const m = HARMLESS_REDIRECT.exec(command.slice(i));
      if (m) { i += m[0].length; continue; }
    }
    // Anything else the shell treats specially: refuse the whole line.
    if (c === '&' || c === '>' || c === '<' || c === '`' || c === '$' || c === '(' || c === ')'
      || c === '{' || c === '}' || c === '\\' || c === '\n' || c === '\r' || c === '\t') return null;
    // A `#` that starts a word begins a comment: everything after it would hide from us.
    if (c === '#' && (i === 0 || command[i - 1] === ' ')) return null;
    // Control characters / invisible formatting have no place in a command we are judging.
    const code = c.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e)
      || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) return null;
    // Collapse unquoted whitespace here (not after the fact) so quoted text is left untouched.
    if (/\s/.test(c)) { if (!spaced) current += ' '; spaced = true; i++; continue; }
    current += c; spaced = false; i++;
  }
  if (!push()) return null;
  if (parts.length < 2 || parts.length > MAX_CHAIN_PARTS) return null;
  return parts;
}

/** The folder of a `cd` that only steps down below the current one (`cd app`, `cd src/ui`), else null.
 *  WHY so narrow: `cd /etc`, `~`, `..`, `-` leave the project the other parts' grants were made for, so
 *  they need their own word-for-word grant. */
export function plainCdTarget(part: string): string | null {
  const m = /^cd ([A-Za-z0-9_][A-Za-z0-9_.@%+=,:-]*(?:\/[A-Za-z0-9_.@%+=,:-]+)*)\/?$/.exec(part);
  if (!m) return null;
  if (m[1].split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return m[1];
}
