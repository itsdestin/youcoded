// The audit as commands (read only), run by scripts/mesh-audit.sh:
//   mesh-audit --mesh-dir <absolute folder> [--project <id>=<absolute folder>]... [--device-id <public id>] [--chat-root <absolute folder of Claude Code chats>]... [--out <new file>]
//        prints the audit as JSON (or writes it to a NEW file), ids, counts and hashes only.
//   mesh-audit-diff <a.json> <b.json> [--json]
//        one plain line per difference; exit code 1 when there is any.
// WHY every folder is explicit: like the inventory tool, this must never wander into the real home folder of the machine it runs on.
// WHY --out refuses to overwrite: an audit is evidence of one moment.
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { takeAudit, type Audit } from './audit';
import { diffAudits, summarizeDiff } from './diff';

interface CliIo { out(s: string): void }

/** `--flag value` pairs (a flag may repeat) and bare words. */
function parse(argv: string[]): { pos: string[]; f: Map<string, string[]> } {
  const pos: string[] = []; const f = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const next = argv[i + 1];
    const v = next === undefined || next.startsWith('--') ? '' : next;
    if (v !== '') i++;
    f.set(a.slice(2), [...(f.get(a.slice(2)) ?? []), v]);
  }
  return { pos, f };
}

async function readAudit(file: string): Promise<Audit | null> {
  const a = JSON.parse(await fsp.readFile(file, 'utf8')) as Audit;
  return a.format === 1 && Array.isArray(a.chats) && Array.isArray(a.projects) ? a : null;
}

/** Returns the process exit code. */
export async function runAuditCli(argv: string[], io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv; const { pos, f } = parse(rest);
  if (cmd === 'mesh-audit') {
    const meshDir = f.get('mesh-dir')?.[0];
    if (!meshDir || !nodePath.isAbsolute(meshDir)) { io.out('usage: mesh-audit --mesh-dir <absolute folder> [--project <id>=<absolute folder>]... [--device-id <id>] [--out <new file>]'); return 2; }
    const projectFolders: Record<string, string> = {};
    for (const p of f.get('project') ?? []) { const i = p.indexOf('='); if (i < 1) { io.out('--project is <id>=<absolute folder>'); return 2; } projectFolders[p.slice(0, i)] = p.slice(i + 1); }
    const audit = await takeAudit({ meshDir, projectFolders, deviceId: f.get('device-id')?.[0] || undefined, chatRoots: (f.get('chat-root') ?? []).filter((r) => nodePath.isAbsolute(r)) });
    const text = JSON.stringify(audit, null, 1);
    const out = f.get('out')?.[0];
    if (!out) { io.out(text); return 0; }
    if (!nodePath.isAbsolute(out)) { io.out('--out must be an absolute path'); return 2; }
    try { await fsp.writeFile(out, text, { flag: 'wx' }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') { io.out('that output file already exists; audits are evidence and are never overwritten'); return 2; } throw e; }
    io.out(`${audit.chats.length} chats, ${audit.projects.length} projects written`);
    return 0;
  }
  if (cmd === 'mesh-audit-diff') {
    if (pos.length !== 2) { io.out('usage: mesh-audit-diff <a.json> <b.json> [--json]'); return 2; }
    const a = await readAudit(pos[0]); const b = await readAudit(pos[1]);
    if (!a || !b) { io.out('one of the files is not an audit this tool wrote'); return 2; }
    const r = diffAudits(a, b);
    io.out(f.has('json') ? JSON.stringify(r, null, 1) : summarizeDiff(r));
    return r.same ? 0 : 1;
  }
  io.out('commands: mesh-audit, mesh-audit-diff');
  return 2;
}
