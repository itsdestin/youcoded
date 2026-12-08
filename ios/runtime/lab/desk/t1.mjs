// Test 2a: real Claude Code inside the Linux-in-WebAssembly engine, under Node on this laptop.
import { createKernel, fetchDistro, directBackend } from './uk/package/dist/node.mjs';
const distroName = process.argv[2] || 'alpine';
const jit = process.argv[3] !== 'nojit';
const t0 = performance.now(); const since = () => ((performance.now() - t0) / 1000).toFixed(1) + 's';
const log = (...a) => console.log(`[${since()}]`, ...a);
const distro = await fetchDistro(distroName);
log('distro ready', distroName, 'jit', jit);
const vm = await createKernel({ distro, net: directBackend(), memoryMiB: 4096, jit });
log('kernel created');
const run = async (label, cmd, args, opts = {}) => {
  const t = performance.now();
  try {
    const r = await vm.exec(cmd, args, { timeout: 900_000, ...opts });
    log(`${label}: ${((performance.now() - t) / 1000).toFixed(1)}s exit=${r.exitCode}`, JSON.stringify((r.stdout || '').slice(-300)), JSON.stringify((r.stderr || '').slice(-400)));
  } catch (e) { log(`${label}: FAILED after ${((performance.now() - t) / 1000).toFixed(1)}s`, String(e && e.message || e).slice(0, 400)); }
};
await run('uname', 'uname', ['-a']);
await run('claude --version (first: downloads it)', 'sh', ['-lc', 'claude --version']);
await run('which', 'sh', ['-lc', 'ls -la ~/.local/bin; du -sh ~/.local/share/claude 2>/dev/null; free -m']);
await run('claude --version (2nd)', 'sh', ['-lc', 'claude --version']);
await run('claude --version (3rd)', 'sh', ['-lc', 'claude --version']);
await run('claude -p hi (not signed in)', 'sh', ['-lc', 'claude -p hi < /dev/null']);
await run('claude -p hi again', 'sh', ['-lc', 'claude -p hi < /dev/null']);
await run('claude --help', 'sh', ['-lc', 'claude --help | head -5']);
log('host memory MB', Math.round(process.memoryUsage().rss / 1048576));
process.exit(0);
