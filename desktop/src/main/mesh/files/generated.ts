// "build", "dist", "out", "target" and "venv" are what programs call the folders they generate, and also ordinary words a person names
// their own folders. The Mesh leaves such a folder out only when something says a program made it (the GitHub sync leaves out every one).
import fs from 'fs';
import path from 'path';

export const MAYBE_GENERATED: readonly string[] = ['build', 'dist', 'out', 'target', 'venv'];
/** Left inside by the program that made the folder. */
const INSIDE = ['pyvenv.cfg', 'CACHEDIR.TAG', 'CMakeCache.txt'];
/** Beside it: a project of a kind that builds into these folders. */
const BESIDE = /^(package\.json|cargo\.toml|pom\.xml|(build|settings)\.gradle(\.kts)?|cmakelists\.txt|makefile|setup\.py|pyproject\.toml|meson\.build|pubspec\.yaml|.+\.(csproj|sln))$/i;
/** With no such sign, a folder this big of files that have never synced is still taken for generated: nobody adds so many by hand. */
const TOO_MANY_UNSIGNED = 5000;

export async function looksGenerated(root: string, dir: string): Promise<boolean> {
  const list = (p: string): Promise<string[]> => fs.promises.readdir(p).catch(() => [] /* benign: gone or unreadable says nothing */);
  const full = path.join(root, dir);
  if ((await list(full)).some((n) => INSIDE.includes(n))) return true;
  // (a "venv" without its pyvenv.cfg is not one, whatever lies beside it)
  return path.basename(dir) !== 'venv' && (await list(path.dirname(full))).some((n) => BESIDE.test(n));
}

/** Which folders holding the not-yet-synced files `untracked` are generated ones: the outermost of each. */
export async function generatedAmong(root: string, untracked: readonly string[], anythingSynced: (dir: string) => Promise<boolean>): Promise<string[]> {
  const holding = new Map<string, number>();
  for (const rel of untracked) {
    const parts = rel.split('/');
    const i = parts.findIndex((c, at) => at < parts.length - 1 && MAYBE_GENERATED.includes(c));
    if (i >= 0) { const dir = parts.slice(0, i + 1).join('/'); holding.set(dir, (holding.get(dir) ?? 0) + 1); }
  }
  const found: string[] = [];
  for (const [dir, count] of holding) if ((await looksGenerated(root, dir)) || (count > TOO_MANY_UNSIGNED && !(await anythingSynced(dir)))) found.push(dir);
  return found;
}
