// "Create your own": copy an installed plugin under a new name and register it like any other.
import fs from 'fs';
import path from 'path';
import { copyDirSync } from './plugin-installer';
import { registerPluginInstall } from './claude-code-registry';
import { pluginsRoot } from './plugin-home';

export async function copyAsOwnPlugin(fromDir: string, name: string, taken: (id: string) => boolean): Promise<{ ok: true; id: string; name: string; dir: string } | { ok: false; error: string }> {
  const clean = name.trim().slice(0, 60);
  const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!id) return { ok: false, error: 'Give it a name with letters or numbers.' };
  const dir = path.join(pluginsRoot(), id);
  // A name the store or Claude Code already uses would later be offered that listing's update.
  if (taken(id) || fs.existsSync(dir)) return { ok: false, error: 'You already have something with that name. Choose another.' };
  // Built beside it and moved in whole; a dot name is never listed as a plugin.
  const staging = path.join(pluginsRoot(), `.own-${id}-${process.pid}`);
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    copyDirSync(fromDir, staging);
    fs.rmSync(path.join(staging, '.git'), { recursive: true, force: true });
    const nested = path.join(staging, '.claude-plugin', 'plugin.json');
    const file = fs.existsSync(nested) ? nested : path.join(staging, 'plugin.json');
    const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...manifest, name: id, version: '1.0.0' }, null, 2));
    fs.renameSync(staging, dir);
    await registerPluginInstall({ id, installPath: dir, version: '1.0.0', description: manifest.description });
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    // Unregistered files would keep the name taken for ever.
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, id, name: clean, dir };
}
