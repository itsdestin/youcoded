// "This other version of a chat is dealt with, up to line N" (resumed as its own chat, or deleted): one synced flag per press on the chat, so
// presses on two devices simply add up. A version that later grows with words a person or assistant wrote after N is listed again.
import type { RuntimeKind } from './store/chain';
import { analyseLine } from './store/classify';

const PREFIX = 'done:';
export const doneFlag = (version: string, line: number): string => `${PREFIX}${version}:${line}`;

/** Every line a press dealt with, furthest last. */
export function doneLines(flags: Record<string, boolean>, version: string): number[] {
  const all: number[] = [];
  for (const [name, on] of Object.entries(flags ?? {})) {
    if (!on || !name.startsWith(`${PREFIX}${version}:`)) continue;
    const n = Number(name.slice(PREFIX.length + version.length + 1));
    if (Number.isSafeInteger(n) && n >= 0) all.push(n);
  }
  return all.sort((a, b) => a - b);
}

/** The furthest line any device dealt with, or null when none did. */
export const doneUpTo = (flags: Record<string, boolean>, version: string): number | null => doneLines(flags, version).at(-1) ?? null;

export async function stillListed(flags: Record<string, boolean>, runtime: RuntimeKind, v: { version: string; lines: number }, read: (from: number, to: number) => Promise<Uint8Array[]>): Promise<boolean> {
  const done = doneUpTo(flags, v.version);
  if (done === null) return true;
  for (let from = done; from < v.lines; from += 500) {
    // (a built-in chat's "reply finished" line counts as conversation for the store, but holds no words)
    if ((await read(from, Math.min(v.lines, from + 500))).some((l) => { const i = analyseLine(runtime, l); return i.conversation && !(i.nativeEnd && i.kind === 'assistant'); })) return true;
  }
  return false;
}
