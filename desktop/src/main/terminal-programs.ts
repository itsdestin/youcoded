// The assistant programs the new-chat form's Terminal can start with. Only these ids are ever run: a screen names an
// id, never a command.
import os from 'os';
import path from 'path';

const PROGRAMS = [
  { id: 'opencode', name: 'OpenCode' },
  { id: 'codex', name: 'Codex' },
  { id: 'pi', name: 'Pi' },
  { id: 'hermes', name: 'Hermes' },
] as const;

/** Installer folders that only the user's shell files add to PATH, so the app's own PATH misses them. */
const EXTRA_DIRS = ['.opencode/bin', '.bun/bin'];

type Which = (cmd: string, opts: { nothrow: true; path?: string }) => Promise<string | null>;

/** The words that start program `id` in the user's shell, or null when it is not installed. */
async function installedCommand(id: string): Promise<string | null> {
  const which = require('which') as Which;
  const onPath = await which(id, { nothrow: true });
  // Windows: name the file found (codex.cmd), or PowerShell prefers npm's codex.ps1, which its default policy refuses.
  if (onPath) return process.platform === 'win32' ? path.basename(onPath) : id;
  if (process.platform === 'win32') return null;
  const extra = await which(id, { nothrow: true, path: EXTRA_DIRS.map((d) => path.join(os.homedir(), d)).join(path.delimiter) });
  // Single quotes read the same in sh, bash, zsh and fish.
  return extra && !extra.includes("'") ? `'${extra}'` : null;
}

export async function detectTerminalPrograms(): Promise<Array<{ id: string; name: string }>> {
  const found = await Promise.all(PROGRAMS.map(async (p) => ((await installedCommand(p.id)) ? { id: p.id, name: p.name } : null)));
  return found.filter((p): p is (typeof PROGRAMS)[number] => p !== null);
}

/** Throws for an id that is not in the list. A program removed since the form listed it is still named, so the
 *  terminal itself says it is missing. */
export async function terminalProgram(id: unknown): Promise<{ name: string; command: string }> {
  const program = PROGRAMS.find((p) => p.id === id);
  if (!program) throw new Error('That program cannot be started in a terminal from here.');
  return { name: program.name, command: (await installedCommand(program.id)) ?? program.id };
}
