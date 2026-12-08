// Test 2b: how much memory does each extra live Claude Code take inside ONE Linux box?
import { createKernel, fetchDistro, directBackend } from './uk/package/dist/node.mjs';
const vm = await createKernel({ distro: await fetchDistro('alpine'), net: directBackend(), memoryMiB: 4096 });
const sh = async (c) => (await vm.exec('sh', ['-lc', c], { timeout: 600_000 })).stdout.trim();
await sh('claude --version');
const used = async () => { const m = await sh("free -m | awk 'NR==2{print $3\" \"$5\" \"$6}'"); return m; };
console.log('baseline used/shared/cache MB:', await used(), '| host rss', Math.round(process.memoryUsage().rss / 1048576));
const ttys = [];
for (let i = 1; i <= 5; i++) {
  const p = await vm.spawn('sh', ['-lc', 'claude'], { cols: 100, rows: 30 });
  let seen = ''; p.output.pipeTo(new WritableStream({ write: (b) => { seen += new TextDecoder().decode(b); } })).catch(() => {});
  ttys.push(p);
  await new Promise((r) => setTimeout(r, 15000));
  const procs = await sh("ps -o rss,comm | awk '/claude/{n++; s+=$1} END{print n\" procs, rss sum \"s}'");
  console.log(`after ${i} live: used/shared/cache MB:`, await used(), '|', procs, '| host rss', Math.round(process.memoryUsage().rss / 1048576), '| screen has', JSON.stringify(seen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\s+/g, ' ').slice(-80)));
}
process.exit(0);
