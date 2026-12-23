/** The letter a Ctrl/Cmd shortcut means. On a Russian, Greek or Hebrew layout `key` is that alphabet's
 *  letter, so the physical key names the shortcut, as in other programs. Latin layouts (Dvorak too) keep
 *  `key`. */
export function shortcutLetter(e: { key: string; code?: string }): string {
  // eslint-disable-next-line no-control-regex
  const foreign = e.key.length === 1 && /[^\x00-\x7f]/.test(e.key);
  const physical = foreign ? /^Key([A-Z])$/.exec(e.code ?? '')?.[1] : undefined;
  return (physical ?? e.key).toLowerCase();
}
