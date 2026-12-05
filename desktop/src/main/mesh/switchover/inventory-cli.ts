// The inventory tool as a command (read only). Two commands:
//   inventory --device <label> --home <absolute folder> [--claude <dir>] [--native <dir>] [--old-sync <dir>] --out <new file>
//        writes one device's inventory as JSON and prints a short plain summary.
//   compare <inventory.json>... [--lens files|mesh|held] [--basis raw|conversation]
//        reads the inventories of N devices and prints the verdict (JSON on `--json`, plain words otherwise); exit code 0 only when every chat is on every device once.
// WHY every folder is an explicit argument: the tool must never wander into the real home folder of the machine it runs on. A missing `--home` is an error, not a default.
// WHY `--out` refuses to overwrite: an inventory is evidence (before/after each device is switched); replacing one silently would lose the "before".
// The Mesh store cannot be opened from the command line while the app has it open (the store takes an exclusive lock), so the command line sees files and today's sync only;
// the Mesh side is added by the in-process callers (the rehearsal, a dev menu) through `meshViewFromService`.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { compareInventories, deviceFolders, summarizeComparison, summarizeInventory, takeInventory, type Basis, type Inventory, type Lens } from './inventory';

export interface CliIo { out(s: string): void }

function flags(argv: string[]): { pos: string[]; f: Map<string, string | true> } {
  const pos: string[] = []; const f = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) f.set(a.slice(2), true); else { f.set(a.slice(2), next); i++; }
  }
  return { pos, f };
}
const str = (f: Map<string, string | true>, k: string): string | undefined => { const v = f.get(k); return typeof v === 'string' ? v : undefined; };

/** Returns the process exit code. */
export async function runInventoryCli(argv: string[], io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv; const { pos, f } = flags(rest);
  if (cmd === 'inventory') {
    const device = str(f, 'device'); const home = str(f, 'home'); const out = str(f, 'out');
    if (!device || !out || (!home && !str(f, 'claude') && !str(f, 'native') && !str(f, 'old-sync'))) { io.out('usage: inventory --device <label> --home <absolute folder> --out <new file>   (folders are never guessed)'); return 2; }
    const base = home ? deviceFolders(home) : {};
    const inv = await takeInventory({ device, claudeProjectsDir: str(f, 'claude') ?? base.claudeProjectsDir, nativeSessionsDir: str(f, 'native') ?? base.nativeSessionsDir, oldSyncConversationsDir: str(f, 'old-sync') ?? base.oldSyncConversationsDir });
    if (!path.isAbsolute(out)) { io.out('--out must be an absolute path'); return 2; }
    try { await fsp.writeFile(out, JSON.stringify(inv, null, 1), { flag: 'wx' }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') { io.out('that output file already exists; inventories are evidence and are never overwritten'); return 2; } throw e; }
    io.out(summarizeInventory(inv));
    return 0;
  }
  if (cmd === 'compare') {
    if (pos.length < 2) { io.out('usage: compare <inventory.json> <inventory.json> ... [--lens files|mesh|held] [--basis raw|conversation] [--json]'); return 2; }
    const invs: Inventory[] = [];
    for (const p of pos) {
      const parsed = JSON.parse(await fsp.readFile(p, 'utf8')) as Inventory;
      if (parsed.format !== 1 || !Array.isArray(parsed.chats)) { io.out(`${path.basename(p)} is not an inventory this tool wrote`); return 2; }
      invs.push(parsed);
    }
    const lens = str(f, 'lens') as Lens | undefined; const basis = str(f, 'basis') as Basis | undefined;
    if ((lens && !['files', 'mesh', 'held'].includes(lens)) || (basis && !['raw', 'conversation'].includes(basis))) { io.out('--lens is files|mesh|held and --basis is raw|conversation'); return 2; }
    const c = compareInventories(invs, { lens, basis });
    io.out(f.has('json') ? JSON.stringify(c, null, 1) : summarizeComparison(c));
    return c.ok ? 0 : 1;
  }
  io.out('commands: inventory, compare');
  return 2;
}
