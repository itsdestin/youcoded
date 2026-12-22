// What one side of the bridge says, as text: its own file plus the members of shared/bridge-methods.ts, each written the
// way that side sends it. Scans that ask "does preload / remote-shim call channel X" read this, not one file.
import path from 'node:path';
import { IPC } from '../../src/shared/backend-contract';
import { readSource } from './guard-scope';

const src = (...p: string[]) => readSource(path.join(__dirname, '..', '..', 'src', ...p));
const keyOf = new Map<string, string>(Object.entries(IPC).map(([k, v]) => [v, k]));
const constants = `const IPC = {\n${Object.entries(IPC).map(([k, v]) => `  ${k}: '${v}',`).join('\n')}\n} as const;\n`;

export function bridgeSource(side: 'preload' | 'shim'): string {
  const shared = src('shared', 'bridge-methods.ts');
  if (side === 'shim') return `${src('renderer', 'remote-shim.ts')}\n${shared.replace(/\bcall\('/g, "invoke('")}`;
  const sent = shared.replace(/\bcall\('([^']+)'/g, (_m, ch: string) => `ipcRenderer.invoke(IPC.${keyOf.get(ch)}`);
  return `${src('main', 'preload.ts')}\n${constants}${sent}`;
}
