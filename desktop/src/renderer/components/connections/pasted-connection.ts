// What a website tells you to add ("mcpServers" JSON, or an `npx …` line) read into the Add connection fields.
// Nothing is saved here: the person still sees the form, its warning, and presses Add.

export interface PastedConnection {
  label?: string;
  /** Program on this computer. */
  program?: string;
  args?: string[];
  env?: { name: string; value: string }[];
  /** A web connection. */
  address?: string;
  key?: string;
  /** Headers the form has no box for, so the person can be told. */
  leftOut?: string[];
  /** How many further connections the pasted text held. */
  more: number;
}

const RUNNERS = /^(npx|uvx|bunx|pipx|pnpm|docker|node|deno|python3?)(\.exe|\.cmd)?$/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const looksLikeOne = (v: unknown): boolean => isObj(v) && (typeof v.command === 'string' || typeof v.url === 'string');

function fromEntry(entry: Obj, label: string | undefined, more: number): PastedConnection {
  if (typeof entry.url === 'string') {
    const headers = isObj(entry.headers) ? entry.headers : {};
    const auth = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    const leftOut = Object.keys(headers).filter((name) => name.toLowerCase() !== 'authorization');
    return { label, address: entry.url, ...(typeof auth === 'string' ? { key: auth.replace(/^Bearer\s+/i, '') } : {}), ...(leftOut.length ? { leftOut } : {}), more };
  }
  return {
    label,
    program: entry.command as string,
    args: Array.isArray(entry.args) ? entry.args.map(String) : [],
    env: isObj(entry.env) ? Object.entries(entry.env).map(([name, value]) => ({ name, value: String(value) })) : [],
    more,
  };
}

function fromJson(text: string): PastedConnection | null {
  // Snippets are often shown without the outer braces, or with a trailing comma.
  const tidy = text.replace(/,(\s*[}\]])/g, '$1').replace(/,\s*$/, '');
  let data: unknown;
  // As written first: the tidying would also touch a comma inside a value.
  for (const candidate of [text, `{${text}}`, tidy, `{${tidy}}`]) {
    try { data = JSON.parse(candidate); break; } catch { /* benign: not JSON in this shape; try the next */ }
  }
  if (!isObj(data)) return null;
  if (looksLikeOne(data)) return fromEntry(data, typeof data.name === 'string' ? data.name : undefined, 0);
  const map = isObj(data.mcpServers) ? data.mcpServers : isObj(data.servers) ? data.servers : data;
  const found = Object.entries(map).filter((e) => looksLikeOne(e[1])) as [string, Obj][];
  return found.length ? fromEntry(found[0][1], found[0][0], found.length - 1) : null;
}

/** Words of a command line, keeping quoted ones whole. */
function words(line: string): string[] {
  return (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
}

const CLAUDE_ADD = /^claude\s+mcp\s+add\s+/;
const unquote = (s: string): string => s.replace(/^(["'])(.*)\1$/, '$2');
const PAIR = /^[A-Za-z_]\w*=/;

/** `claude mcp add [options] <name> <address or program> [args…]`, the line most connection pages give. */
function fromClaudeAdd(line: string): PastedConnection | null {
  // Quoted parts stay inside their word: -e KEY="two words".
  const tokens = line.replace(CLAUDE_ADD, '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const positional: string[] = [];
  const env: { name: string; value: string }[] = [];
  const headers: Record<string, string> = {};
  const isAddress = () => /^https?:/i.test(positional[1] ?? '');
  for (let i = 0; i < tokens.length; i++) {
    const token = unquote(tokens[i]);
    if (token === '--') { positional.push(...tokens.slice(i + 1).map(unquote)); break; }
    // Past the program's name, dashes are the program's own.
    if (positional.length >= 2 && !isAddress()) { positional.push(token); continue; }
    if (!token.startsWith('-')) { positional.push(token); continue; }
    const [flag, inline] = token.startsWith('--') && token.includes('=') ? [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)] : [token, undefined];
    if (flag === '--client-secret') continue;
    const value = inline ?? unquote(tokens[++i] ?? '');
    if (flag === '-e' || flag === '--env') {
      const pairs = [value];
      while (PAIR.test(tokens[i + 1] ?? '')) pairs.push(tokens[++i]);
      for (const pair of pairs.filter((p) => PAIR.test(p))) env.push({ name: pair.slice(0, pair.indexOf('=')), value: unquote(pair.slice(pair.indexOf('=') + 1)) });
    } else if (flag === '-H' || flag === '--header') {
      const at = value.indexOf(':');
      if (at > 0) headers[value.slice(0, at).trim()] = value.slice(at + 1).trim();
    }
  }
  const [label, target, ...args] = positional;
  if (!label || !target) return null;
  return /^https?:/i.test(target)
    ? fromEntry({ url: target, headers }, label, 0)
    : { label, program: target, args, env, more: 0 };
}

export function parsePastedConnection(raw: string): PastedConnection | null {
  const text = raw.trim().replace(/^```\w*\s*|\s*```$/g, '').trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('"')) return fromJson(text);
  // One command, possibly continued over lines with a backslash.
  const line = text.replace(/\\\r?\n/g, ' ').replace(/^\$\s+/, '');
  if (/\n/.test(line)) return null;
  if (CLAUDE_ADD.test(line)) return fromClaudeAdd(line);
  const [program, ...args] = words(line);
  return program && args.length && RUNNERS.test(program) ? { program, args, env: [], more: 0 } : null;
}
