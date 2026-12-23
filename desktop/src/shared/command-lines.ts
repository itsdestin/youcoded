// A joined-up command cut into the lines a person reads. For DISPLAY only: permission checks use bash-chain.ts.

/** What opens a block: cutting inside one would show `do`, or half a `[[ test ]]`, as if it were a command. */
const BLOCK = /(?:^|[\s;&|(])(?:for|while|until|if|case|select|function)\s|\{\s|\[\[|<</;

/** The parts between unquoted `&&`, `;` and new lines, each word for word; `||`, pipes and redirects stay on their
 *  line. One entry when there is nothing to cut, or when a cut could mislead: the whole command, never less. */
export function commandLines(command: string): string[] {
  const whole = [command.trim()];
  if (BLOCK.test(command)) return whole;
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
    if (c === '#' && (i === 0 || /\s/.test(command[i - 1]))) {
      const end = command.indexOf('\n', i);
      line += command.slice(i, end < 0 ? undefined : end);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (depth < 0) return whole;
    if (depth === 0 && c === '&' && command[i + 1] === '&') { cut(); i++; continue; }
    if (depth === 0 && (c === ';' || c === '\n')) { cut(); continue; }
    line += c;
  }
  if (quote || depth !== 0) return whole;
  cut();
  return lines.length ? lines : whole;
}
