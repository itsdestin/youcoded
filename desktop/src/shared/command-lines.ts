// A joined-up command cut into the lines a person reads. For DISPLAY only: permission checks use bash-chain.ts.

/** What opens a block: cutting inside one would show `do`, or half a `[[ test ]]`, as if it were a command. */
const BLOCK = /(?:^|[\s;&|(])(?:for|while|until|if|case|select|function)\s|\{\s|\[\[|<</;

/** The parts between unquoted `&&`, `;` and new lines, each word for word; `||`, pipes and redirects stay on their
 *  line. One entry when there is nothing to cut, or when a cut could mislead: the whole command, never less. */
export function commandLines(command: string): string[] {
  const whole = [command.trim()];
  return (BLOCK.test(command) ? null : cutLines(command)) ?? whole;
}

/** What `commandUnits` cannot follow: a cut inside one of these would read as a command of its own. */
const UNREADABLE = /(?:^|[\s;&|(])(?:case|select|function)\s|\{\s|\[\[|<</;

/** The command with its comments gone, one part a line: an apostrophe in a comment must not read as a quote. */
export const withoutComments = (command: string): string => (command.includes('<<') ? null : cutLines(command, false)?.join('\n')) ?? command;

/** The same cuts without the comments, each loop or `if` kept in one piece; `null` when that cannot be told apart. */
export function commandUnits(command: string): string[][] | null {
  const lines = UNREADABLE.test(command) ? null : cutLines(command, false);
  if (!lines) return null;
  const units: string[][] = [];
  let depth = 0;
  for (const line of lines) {
    if (depth > 0) units[units.length - 1].push(line);
    else units.push([line]);
    if (/^(?:(?:do|then|else)\s+)*(?:for|while|until|if)\s/.test(line)) depth++;
    else if (/^(?:done|fi)\b/.test(line) && --depth < 0) return null;
  }
  return depth === 0 ? units : null;
}

function cutLines(command: string, comments = true): string[] | null {
  const lines: string[] = [];
  let line = '';
  let quote = '';
  let depth = 0;
  const cut = () => { if (line.trim()) lines.push(line.trim()); line = ''; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    // A backslash keeps the next character with it, a line break included.
    if (c === '\\' && quote !== "'") { line += c + (command[++i] ?? ''); continue; }
    if (quote) { if (c === quote) quote = ''; line += c; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; line += c; continue; }
    // A comment runs to the end of its line, whatever it holds.
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      const end = command.indexOf('\n', i);
      if (comments) line += command.slice(i, end < 0 ? undefined : end);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (depth < 0) return null;
    if (depth === 0 && c === '&' && command[i + 1] === '&') { cut(); i++; continue; }
    if (depth === 0 && (c === ';' || c === '\n')) { cut(); continue; }
    line += c;
  }
  if (quote || depth !== 0) return null;
  cut();
  return lines.length ? lines : null;
}
