// "Downloads from <website> only": the narrow Always-allow choice for a curl/wget download.
//
// Its own rule kind (match: 'download-host'), not a glob: `curl*https://github.com/*` also matches
// `curl https://evil.example -o x https://github.com/y`. The website comes from a PARSED address, by one function that
// both the offer (bash-grant-shapes) and the engine (subject-glob) call.
//
// A speed bump, not a sandbox, so it is an ALLOWLIST: only the options below with ONE strictly spelled http(s) address
// pass. Following redirects is allowed only because the engine then runs the command guarded: every hop must stay on the
// same website (main/harness/download-guard.ts). --location-trusted and --max-redirect=N are refused. Anything else
// returns { ok: false } and only the word-for-word choice is offered. riskyVariant is re-checked here.
import { riskyVariant } from './bash-risky-variants';
import { spend } from './work-limit';

export type DownloadHostVerdict =
  // url = the one address as typed; followsRedirects = the command would follow links (so it must run guarded).
  | { ok: true; program: 'curl' | 'wget'; host: string; url: string; followsRedirects: boolean }
  // 'redirects' = follows links in a way the guard cannot limit.
  | { ok: false; reason: 'redirects' | 'unclear' };

const UNCLEAR: DownloadHostVerdict = { ok: false, reason: 'unclear' };
const REDIRECTS: DownloadHostVerdict = { ok: false, reason: 'redirects' };

function words(command: string): string[] {
  return (command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((t) => t.replace(/["'\\]/g, ''));
}

// Letters of a short-option cluster that take no value, per program. Only plain, quiet download options.
const CURL_FLAG_LETTERS = 'sSfOJIg';
const CURL_VALUE_SHORT = new Set(['-o', '-m']);
const CURL_FLAG_LONG = new Set(['--silent', '--show-error', '--fail', '--remote-name', '--remote-header-name', '--head', '--globoff', '--compressed', '--no-progress-meter']);
const CURL_VALUE_LONG = new Set(['--output', '--max-time', '--connect-timeout', '--retry']);
const WGET_FLAG = new Set(['-q', '-nv', '-c', '-N', '--quiet', '--no-verbose', '--continue', '--timestamping']);
const WGET_VALUE = new Set(['-O', '--output-document', '-T', '--timeout', '-t', '--tries']);

const NUMBER = /^\d{1,6}(\.\d{1,3})?$/;
// Home-network and private-use endings: a download from one is not "a website".
const PRIVATE_TLDS = new Set(['local', 'localhost', 'internal', 'lan', 'home', 'corp', 'intranet', 'private', 'localdomain', 'test', 'invalid', 'example']);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// Everything after the host: path, query, fragment — and nothing that could be read two ways.
const ADDRESS = /^(https?):\/\/([A-Za-z0-9.-]+)([/?#][A-Za-z0-9._~:/?#&=+,;%!()-]*)?$/;

/** The website of a plain http(s) address, or null when anything about it is unusual. */
export function strictHostOf(word: string): string | null {
  const m = ADDRESS.exec(word);
  if (!m) return null;
  const host = m[2].toLowerCase();
  if (host.length > 253 || host.endsWith('.') || host.startsWith('.')) return null;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  // A last part with a digit in it is an IP number (127.0.0.1, 0x7f.1, 2130706433), never a website name.
  if (!TLD.test(tld) || PRIVATE_TLDS.has(tld)) return null;
  // Second opinion from the platform's own parser: it must read the same website we did.
  try {
    const u = new URL(word);
    if (u.hostname !== host || u.username !== '' || u.password !== '' || u.port !== '') return null;
  } catch { return null; }
  return host;
}

/** Hide quoted runs so operators inside quotes (an `&` in a web address) are not mistaken for shell syntax. */
function unquoted(command: string): string {
  return command.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
}

/** What website this single curl/wget download talks to, or why that cannot be said.
 *  null = not a curl/wget command at all. */
export function downloadHostVerdict(command: string): DownloadHostVerdict | null {
  spend(command.length);
  const list = words(command);
  const program = list[0];
  if (program !== 'curl' && program !== 'wget') return null;
  // A second command, a redirect or a fill-in: not a plain download. (riskyVariant also refuses variables.)
  if (/[;&|<>`$\n\r(){}\\]/.test(unquoted(command))) return UNCLEAR;
  if (riskyVariant(command) !== null) return UNCLEAR;

  let address: string | null = null;
  let maxRedirectZero = false;
  let curlFollows = false;
  for (let i = 1; i < list.length; i++) {
    const t = list[i];
    if (!t.startsWith('-')) {
      if (address !== null) return UNCLEAR; // two addresses (or a stray word): not one website
      address = t;
      continue;
    }
    if (program === 'curl') {
      // --location-trusted sends the person's password on to the other website: never covered.
      if (t === '--location-trusted') return REDIRECTS;
      if (t === '--location') { curlFollows = true; continue; }
      // A short cluster such as -sSL: L means follow links; the other letters must still be plain download letters.
      if (/^-[A-Za-z]+$/.test(t) && t.slice(1).includes('L')) {
        if (![...t.slice(1)].every((ch) => ch === 'L' || CURL_FLAG_LETTERS.includes(ch))) return UNCLEAR;
        curlFollows = true;
        continue;
      }
      if (t.startsWith('--')) {
        const eq = t.indexOf('=');
        const name = eq === -1 ? t : t.slice(0, eq);
        if (CURL_FLAG_LONG.has(name) && eq === -1) continue;
        if (CURL_VALUE_LONG.has(name)) {
          const value = eq === -1 ? list[++i] : t.slice(eq + 1);
          if (value === undefined || value === '' || value.startsWith('-')) return UNCLEAR;
          if (name !== '--output' && !NUMBER.test(value)) return UNCLEAR;
          continue;
        }
        return UNCLEAR;
      }
      if (CURL_VALUE_SHORT.has(t)) {
        const value = list[++i];
        if (value === undefined || value === '' || value.startsWith('-')) return UNCLEAR;
        if (t === '-m' && !NUMBER.test(value)) return UNCLEAR;
        continue;
      }
      if (/^-[A-Za-z]+$/.test(t) && [...t.slice(1)].every((ch) => CURL_FLAG_LETTERS.includes(ch))) continue;
      return UNCLEAR;
    }
    // wget
    if (t === '--max-redirect=0') { maxRedirectZero = true; continue; }
    if (t.startsWith('--max-redirect=')) return REDIRECTS;
    if (t === '--max-redirect') {
      if (list[i + 1] !== '0') return REDIRECTS;
      maxRedirectZero = true; i++; continue;
    }
    if (WGET_FLAG.has(t)) continue;
    const eq = t.indexOf('=');
    const name = t.startsWith('--') && eq !== -1 ? t.slice(0, eq) : t;
    if (WGET_VALUE.has(name)) {
      const value = t.startsWith('--') && eq !== -1 ? t.slice(eq + 1) : list[++i];
      if (value === undefined || value === '' || value.startsWith('-')) return UNCLEAR;
      if (name !== '-O' && name !== '--output-document' && !NUMBER.test(value)) return UNCLEAR;
      continue;
    }
    return UNCLEAR;
  }
  if (address === null) return UNCLEAR;
  const host = strictHostOf(address);
  if (host === null) return UNCLEAR;
  // wget follows redirects unless told not to; curl only with -L / --location.
  const followsRedirects = program === 'wget' ? !maxRedirectZero : curlFollows;
  // The guard re-issues a following command with every word re-quoted, so quoting must not be able to change any word.
  if (followsRedirects && !list.every((w) => w === address || SAFE_WORD.test(w))) return REDIRECTS;
  return { ok: true, program, host, url: address, followsRedirects };
}

const SAFE_WORD = /^[A-Za-z0-9._\/=,+:-]+$/;
const shq = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;

/** The same download rewritten so it can NOT follow a link, with `finalUrl` (where the guard already walked the same-site
 *  links) as the address; null if it cannot be re-issued. Rewriting, not watching: a second, different answer from the
 *  site still cannot lead elsewhere. */
export function sameSiteDownloadCommand(command: string, finalUrl: string): string | null {
  const v = downloadHostVerdict(command);
  if (!v || !v.ok || !v.followsRedirects || strictHostOf(finalUrl) !== v.host) return null;
  const list = words(command);
  const out: string[] = [];
  for (const w of list) {
    if (w === v.url) { out.push(shq(finalUrl)); continue; }
    if (v.program === 'curl') {
      if (w === '--location') continue;
      if (/^-[A-Za-z]+$/.test(w) && w.includes('L')) {
        const rest = w.replace(/L/g, '');
        if (rest !== '-') out.push(rest);
        continue;
      }
    }
    // Every other word already passed SAFE_WORD, so it needs no quoting (and quoting could only change its meaning).
    out.push(w);
    if (v.program === 'wget' && w === list[0]) out.push('--max-redirect=0');
  }
  return out.join(' ');
}

/** The saved rule's pattern: `curl github.com`. */
export function downloadHostPattern(program: 'curl' | 'wget', host: string): string {
  return `${program} ${host}`;
}

/** Does a saved `download-host` rule cover this command? The engine's one question. */
export function downloadHostRuleCovers(pattern: string | undefined, subject: string, opts: { allowFollowing?: boolean } = {}): boolean {
  if (pattern === undefined) return false;
  const v = downloadHostVerdict(subject);
  if (v === null || !v.ok || downloadHostPattern(v.program, v.host) !== pattern) return false;
  // WHY: a link-following download is covered only where the engine can run it guarded (default: yes, a whole command).
  return v.followsRedirects ? opts.allowFollowing !== false : true;
}
