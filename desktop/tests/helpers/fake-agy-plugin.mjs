// A fake `agy plugin ...` for the skills-sync tests. Mirrors the measured behaviour of agy 1.5.30: `import claude` reads
// <HOME>/.claude/settings.json + installed_plugins.json and only sees plugins with .claude-plugin/plugin.json; a plain
// import skips what is already imported, --force re-copies; `import <dir>` needs .claude-plugin/plugin.json; `uninstall`
// removes from the manifest. Every call is appended to <HOME>/calls.log. A file <HOME>/hang makes it never answer.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const home = process.env.HOME;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(home, 'calls.log'), args.join(' ') + '\n');
// A file <HOME>/hang-stubborn makes it ignore SIGTERM and start a grandchild; both pids go to <HOME>/pids.log (kill-tree tests).
if (fs.existsSync(path.join(home, 'hang-stubborn'))) {
  process.on('SIGTERM', () => {});
  const kid = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'ignore' });
  fs.appendFileSync(path.join(home, 'pids.log'), `${process.pid}\n${kid.pid}\n`);
  setInterval(() => {}, 1000);
} else if (fs.existsSync(path.join(home, 'hang'))) setInterval(() => {}, 1000);
else main();
function main() {
  const cfg = path.join(home, '.gemini', 'config');
  const mf = path.join(cfg, 'import_manifest.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { return { imports: [] }; } };
  const write = (m) => { fs.mkdirSync(cfg, { recursive: true }); fs.writeFileSync(mf, JSON.stringify(m)); };
  const force = args.includes('--force');
  const one = (dir, m) => {
    const j = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
    const have = m.imports.find((e) => e.name === j.name);
    if (have && !force) { console.log(`  [skip]  ${j.name} (already imported, use --force to re-import)`); return; }
    m.imports = m.imports.filter((e) => e.name !== j.name);
    // importedAt as real agy writes it (recorded 2026-12-19): ISO time to the second.
    m.imports.push({ name: j.name, source: 'claude-code', importedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), components: ['skills'] });
    fs.mkdirSync(path.join(cfg, 'plugins', j.name), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'plugins', j.name, 'copied-from'), dir);
    console.log(`  [ok]    ${j.name}`);
    if (fs.existsSync(path.join(dir, 'sse'))) console.log('          ⚠ MCP server "demo-sse" skipped: the legacy SSE transport isn\'t supported');
  };
  if (args[0] === 'plugin' && args[1] === 'import' && args[2] === 'claude') {
    const m = read();
    const enabled = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).enabledPlugins || {};
    const inst = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')).plugins;
    for (const k of Object.keys(enabled).filter((x) => enabled[x])) {
      const dir = inst[k]?.[0]?.installPath;
      if (dir && fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))) one(dir, m);
    }
    write(m);
  } else if (args[0] === 'plugin' && args[1] === 'import') {
    const m = read();
    if (!fs.existsSync(path.join(args[2], '.claude-plugin', 'plugin.json'))) { console.error('Error: could not detect extension type'); process.exit(1); }
    one(args[2], m); write(m);
  } else if (args[0] === 'plugin' && args[1] === 'uninstall') {
    const m = read(); m.imports = m.imports.filter((e) => e.name !== args[2]); write(m);
    fs.rmSync(path.join(cfg, 'plugins', args[2]), { recursive: true, force: true });
    console.log(`Uninstalled plugin "${args[2]}"`);
  } else { console.error('unsupported'); process.exit(2); }
}
