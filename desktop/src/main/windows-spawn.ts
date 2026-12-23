// How to start a program that may be a Windows `.cmd`/`.bat` shim (npm installs `claude` and `agy` that way).
// Its own file so every caller can import it without an import cycle.

/** WHY: Windows refuses to spawn `.cmd`/`.bat` without `shell: true` ("spawn EINVAL"). Shell only for those;
 * everything else keeps the no-injection guarantee. Args must hold no cmd.exe metacharacters (& | > < ^ %). */
export function shouldUseShell(cmd: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}

/** cmd.exe quoting for one word (our args are paths and fixed words). */
const quoteForCmd = (word: string): string => `"${word.replace(/"/g, '""')}"`;

/** Also keeps `%` literal: cmd expands %NAME% even inside quotes, so each is written outside them as ^%. */
const quoteArgForCmd = (word: string): string => quoteForCmd(word).replace(/%/g, '"^%"');

/** Quote only when a shell runs a `.cmd`/`.bat`: Node then joins the words with spaces, so an unquoted
 *  "C:\\Users\\John Smith\\…" is split at the space. */
export function planSpawn(program: string, args: string[], platform: NodeJS.Platform): { file: string; args: string[]; shell: boolean } {
  if (!shouldUseShell(program, platform)) return { file: program, args, shell: false };
  return { file: quoteForCmd(program), args: args.map((a) => (/[\s"&|<>^%()]/.test(a) ? quoteArgForCmd(a) : a)), shell: true };
}
