// Teaches an xterm terminal to count joined emoji as Claude Code does: each emoji CLUSTER is one 2-column character, while
// xterm's Unicode 11 counts the parts. Without this every redraw after one lands columns off, in the visible terminal and
// the hidden copy session-screens.ts reads, breaking the message box outline so the app believes a question is open.
// (test-conpty/probe-terminal-widths.mjs, check-terminal-widths.mjs.)
//
// On top of Unicode 11: ZWJ after an emoji joins the next; VS16 after an emoji or keycap base makes 2 columns; a skin-tone
// modifier adds none. Joiners between letters (Persian, Hindi) are untouched.
import type { Terminal as XTerm } from '@xterm/xterm';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { Unicode11Addon } from '@xterm/addon-unicode11';

type Provider = { readonly version: string; wcwidth(codepoint: number): 0 | 1 | 2; charProperties(codepoint: number, preceding: number): number };

// xterm's packed character properties (UnicodeService): kind/state << 3 | width << 1 | shouldJoin.
const pack = (state: number, width: number, join: boolean) => ((state & 0xffffff) << 3) | ((width & 3) << 1) | (join ? 1 : 0);
const widthOf = (value: number) => (value >> 1) & 3;
const stateOf = (value: number) => value >> 3;

const EMOJI = 1;       // the cluster started with an emoji
const KEYCAP_BASE = 2; // the cluster started with 0-9, # or * (a keycap when VS16/U+20E3 follow)
const AFTER_ZWJ = 4;   // the cluster's last character was a zero-width joiner

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
// A lookup table: this runs for every drawn character. Nothing below U+00A9 is pictographic.
const BMP_SEEN = new Uint8Array(0x10000); // 0 = not yet tested, 1 = no, 2 = yes
const ASTRAL_SEEN = new Map<number, boolean>();
function isEmoji(cp: number): boolean {
  if (cp < 0xa9) return false;
  if (cp < 0x10000) {
    let seen = BMP_SEEN[cp];
    if (seen === 0) { seen = PICTOGRAPHIC.test(String.fromCharCode(cp)) ? 2 : 1; BMP_SEEN[cp] = seen; }
    return seen === 2;
  }
  let yes = ASTRAL_SEEN.get(cp);
  if (yes === undefined) { yes = PICTOGRAPHIC.test(String.fromCodePoint(cp)); if (ASTRAL_SEEN.size < 4096) ASTRAL_SEEN.set(cp, yes); }
  return yes;
}
const isSkinTone = (cp: number) => cp >= 0x1f3fb && cp <= 0x1f3ff;
const isKeycapBase = (cp: number) => (cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a;

/** The Unicode 11 provider, taken through the add-on's own public activate() so no xterm internals are touched. */
function unicode11(): Provider {
  let captured: Provider | undefined;
  new Unicode11Addon().activate({ unicode: { register: (p: Provider) => { captured = p; } } } as never);
  if (!captured) throw Error('Unicode 11 provider unavailable');
  return captured;
}

function claudeCodeWidths(base: Provider = unicode11()): Provider {
  return {
    version: 'claude-code',
    wcwidth: (cp) => base.wcwidth(cp),
    charProperties(cp, preceding) {
      const state = stateOf(preceding);
      const prevWidth = widthOf(preceding);
      if (preceding !== 0 && state & EMOJI) {
        if (cp === ZWJ) return pack(EMOJI | AFTER_ZWJ, prevWidth, true);
        if ((state & AFTER_ZWJ && isEmoji(cp)) || isSkinTone(cp)) return pack(EMOJI, Math.max(prevWidth, 2), true);
      }
      if (preceding !== 0 && cp === VS16 && state & (EMOJI | KEYCAP_BASE)) return pack(state & ~AFTER_ZWJ, 2, true);
      const value = base.charProperties(cp, preceding);
      // A mark joined onto the cluster keeps the cluster's state; a new character starts its own.
      if (value & 1) return pack(state & ~AFTER_ZWJ, widthOf(value), true);
      return pack(isEmoji(cp) ? EMOJI : isKeycapBase(cp) ? KEYCAP_BASE : 0, widthOf(value), false);
    },
  };
}

/** Use Claude Code's widths in this terminal (the visible one, or the computer's hidden copy). Never breaks the terminal:
 *  if the table cannot be set up it falls back to plain Unicode 11 widths, exactly what the app used before. */
export function applyClaudeCodeWidths(term: Pick<XTerm | HeadlessTerminal, 'unicode' | 'loadAddon'>): void {
  try {
    term.unicode.register(claudeCodeWidths());
    term.unicode.activeVersion = 'claude-code';
  } catch {
    try { term.loadAddon(new Unicode11Addon() as never); term.unicode.activeVersion = '11'; } catch { /* default widths */ }
  }
}
