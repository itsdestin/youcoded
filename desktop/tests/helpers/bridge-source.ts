// What one side of the bridge says, as text: its own file plus shared/bridge-methods.ts, each shared request written the
// way that side sends it. Scans that ask "does preload / remote-shim call channel X" read this, not one file.
// A shared request counts for a side only if the method-by-method recording (bridge-wire.test.ts) shows it sending it.
import path from 'node:path';
import { IPC } from '../../src/shared/backend-contract';
import { readSource } from './guard-scope';

const src = (...p: string[]) => readSource(path.join(__dirname, '..', '..', 'src', ...p));
const keyOf = new Map<string, string>(Object.entries(IPC).map(([k, v]) => [v, k]));
const constants = `const IPC = {\n${Object.entries(IPC).map(([k, v]) => `  ${k}: '${v}',`).join('\n')}\n} as const;\n`;

/** The channels a side really sends, read from its recording. */
export function sentBy(side: 'preload' | 'shim'): Set<string> {
  const recorded = readSource(path.join(__dirname, '..', 'fixtures', `bridge-wire-${side}.txt`));
  const sent = side === 'preload' ? /\b(?:invoke|send) ([^ |]+)/g : /(?:\| | ; )([a-z][\w-]*:[\w:-]+) /g;
  return new Set([...recorded.matchAll(sent)].map((m) => m[1]));
}

export function bridgeSource(side: 'preload' | 'shim'): string {
  const sent = sentBy(side);
  const shared = src('shared', 'bridge-methods.ts').replace(/\bcall\('([^']+)'/g, (_m, ch: string) =>
    !sent.has(ch) ? 'notSentByThisSide(' : side === 'shim' ? `invoke('${ch}'` : `ipcRenderer.invoke(IPC.${keyOf.get(ch)}`);
  return side === 'shim'
    ? `${src('renderer', 'remote-shim.ts')}\n${shared}`
    : `${src('main', 'preload.ts')}\n${constants}${shared}`;
}
