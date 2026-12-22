// Installing only some parts of a plugin: the whole plugin is fetched and checked as usual, then
// everything not asked for is removed. A part is "skill:<name>" or "agent:<name>".
import fs from 'fs';
import path from 'path';

const PART_RE = /^(skill|agent):([A-Za-z0-9][A-Za-z0-9._-]*)$/;

// What a part may lean on; nothing here runs unasked.
const SHARED = /^(skills|agents|scripts|lib|references|assets|shared|\.claude-plugin|plugin\.json|LICENSE.*|README.*)$/i;

const partPath = (dir: string, part: string): string | undefined => {
  const m = PART_RE.exec(part);
  if (!m) return undefined;
  return m[1] === 'skill' ? path.join(dir, 'skills', m[2]) : path.join(dir, 'agents', `${m[2]}.md`);
};

/** False, with nothing removed, when a wanted part is not in the usual place for one. */
export function keepOnlyParts(dir: string, parts: string[]): boolean {
  const wanted = parts.map((p) => partPath(dir, p));
  if (wanted.length === 0 || wanted.some((p) => !p || !fs.existsSync(p))) return false;
  const keep = new Set(wanted as string[]);
  // An allow-list: hooks, connections and the app's own manifests (hooks-manifest.json, mcp-manifest.json)
  // all run or connect on their own, and a new kind added later must not slip through.
  for (const name of fs.readdirSync(dir)) {
    if (!SHARED.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  for (const folder of ['skills', 'agents']) {
    const root = path.join(dir, folder);
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (!keep.has(path.join(root, name))) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  }
  for (const file of [path.join(dir, '.claude-plugin', 'plugin.json'), path.join(dir, 'plugin.json')]) {
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['commands', 'hooks', 'mcpServers', 'skills', 'agents']) delete manifest[key];
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  }
  return true;
}
