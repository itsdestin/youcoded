// The keys a paired device may press in the terminal of a chat it is watching: a closed list, by name. The running device turns a name into bytes itself; words never travel this way.

const NAMED = {
  escape: '\x1b', tab: '\t', 'shift-tab': '\x1b[Z', enter: '\r',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  home: '\x1b[H', end: '\x1b[F', 'page-up': '\x1b[5~', 'page-down': '\x1b[6~',
} as const;

/** One code point that is not a control character (for menus that want a letter or a number). */
const isPrintable = (k: string) => [...k].length === 1 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(k);
// WHY no v: Ctrl+V makes Claude Code attach whatever is on the clipboard of the computer it runs on, which the presser cannot see.
const CTRL = /^ctrl-([a-uw-z])$/;
const CTRL_V = 22;

/** What a key writes to the terminal, or null when it is not on the list. */
export function terminalKeyBytes(key: unknown): string | null {
  if (typeof key !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(NAMED, key)) return NAMED[key as keyof typeof NAMED];
  const ctrl = CTRL.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1].charCodeAt(0) - 96);
  return isPrintable(key) ? key : null;
}

export const isPrintableKey = (key: string): boolean => isPrintable(key);

/** The name of what a terminal view typed, or null when it is not one key (a paste, a mouse report). */
export function terminalKeyOf(data: string): string | null {
  // an application-cursor-mode arrow or Home/End is the same key
  const plain = /^\x1bO[ABCDHF]$/.test(data) ? `\x1b[${data[2]}` : data;
  const named = Object.entries(NAMED).find(([, bytes]) => bytes === plain);
  if (named) return named[0];
  const code = plain.length === 1 ? plain.charCodeAt(0) : 0;
  if (code >= 1 && code <= 26 && code !== CTRL_V) return `ctrl-${String.fromCharCode(code + 96)}`;
  return isPrintable(plain) ? plain : null;
}
