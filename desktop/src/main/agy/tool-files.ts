// The private file that carries a chat's tool settings (its secrets included) to the app's own tool servers.
//
// WHY a file: Antigravity keeps everything it is handed for a tool server (program, arguments, environment) in its own saved chat, in
// plain text, for good (seen in ~/.gemini/antigravity-cli/conversations/<id>.db, 1.5.32). So it is handed only the PATH of this file.
// The file is readable by this user alone, lies outside the project and outside Antigravity's folders, and goes when the chat closes;
// the secrets in it stop working at the same moment, so a copy made meanwhile is worth nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from '../atomic-write';
import { ensurePrivateTempDir } from '../private-temp-dir';

/** One tool server's start-up settings, as the app's deploy functions make them. */
export interface ToolServerConfig { command: string; args: string[]; env?: Record<string, string> }

/**
 * `node launcher.cjs <settings file> <server name>`: reads the server's settings and becomes that server.
 * WHY a launcher: the servers read their settings from the environment, as Claude Code gives them; this way they stay unchanged.
 */
const LAUNCHER_JS = `'use strict';
var fs = require('fs');
var server;
try { server = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))[process.argv[3]]; } catch (e) { /* said below */ }
if (!server) { process.stderr.write('youcoded tools: this chat is closed, or its settings could not be read\\n'); process.exit(1); }
Object.keys(server.env).forEach(function (key) { process.env[key] = server.env[key]; });
process.argv = [process.argv[0]].concat(server.args);
require(server.args[0]);
`;

const ENTRY = /^(\d+)-[0-9a-f]{8}$/;
const NAME_ENDING_FILE = 'antigravity-tool-names';

export interface ToolFilesOptions {
  /** The app's own data folder. Absent (tests) = the name ending lasts for this object only. */
  dataDir?: string;
  /** Where private files may go, best first (tests). */
  privateRoots?: string[];
  /** Tests: which folders belong to this running app. */
  isMine?: (dir: string) => boolean;
}

export interface ChatToolFile { launcher: string; settings: string; ensure(): Promise<void>; remove(): Promise<void> }

export class AgyToolFiles {
  private ending: Promise<string> | null = null;
  private readonly mine = new Set<string>();
  constructor(private readonly opts: ToolFilesOptions = {}) {}

  /**
   * One random ending for this installation, made once and kept in the app's data folder.
   * WHY fixed: agy keeps a folder for every server name it has ever seen and never removes it, so changing names would pile up.
   * WHY random: the person's own Antigravity settings may already hold a server called `youcoded`; agy then keeps theirs under that
   * name and renames ours, and judging by the plain name would approve somebody else's tool.
   */
  nameEnding(): Promise<string> { return (this.ending ??= this.readEnding()); }

  private async readEnding(): Promise<string> {
    const fresh = randomBytes(4).toString('hex');
    if (!this.opts.dataDir) return fresh;
    const file = path.join(this.opts.dataDir, NAME_ENDING_FILE);
    const saved = (await fs.promises.readFile(file, 'utf8').catch(() => '')).trim();
    if (/^[0-9a-f]{8}$/.test(saved)) return saved;
    await atomicWrite(file, `${fresh}\n`).catch(() => { /* benign: this run's names are then used once and a new one is made next time */ });
    return fresh;
  }

  /**
   * WHY the login session's own folder first: it is outside the home folder (which is itself often the project), only this user can
   * open it, and the system empties it at logout. The app's data folder is the last resort.
   */
  private roots(): string[] {
    return this.opts.privateRoots ?? [process.env.XDG_RUNTIME_DIR, os.tmpdir(), this.opts.dataDir].filter((d): d is string => !!d);
  }
  private async base(root: string): Promise<string> { return path.join(root, `youcoded-tools-${await this.nameEnding()}`); }

  /** Write the file for one chat. Throws when no private place could be used. */
  async create(cwd: string, servers: Record<string, ToolServerConfig>): Promise<ChatToolFile> {
    const project = await real(cwd);
    const roots = this.roots();
    const outside: string[] = [];
    for (const root of roots) if (!isInside(await real(root), project)) outside.push(root);
    let failure: unknown = new Error('no private folder');
    // WHY a folder inside the project is still used when there is no other (a project that is the whole disk): the file is private there too.
    for (const root of outside.length ? outside : roots) {
      const dir = path.join(await this.base(root), `${process.pid}-${randomBytes(4).toString('hex')}`);
      // WHY .cjs: a package.json further up that says "type": "module" would make Node refuse `require` in a .js file.
      const launcher = path.join(dir, 'launcher.cjs');
      const settings = path.join(dir, 'settings.json');
      let removed = false;
      const write = async () => {
        await ensurePrivateTempDir(path.dirname(dir));
        await ensurePrivateTempDir(dir);
        await fs.promises.writeFile(launcher, LAUNCHER_JS, { mode: 0o600 });
        await fs.promises.writeFile(settings, JSON.stringify(servers), { mode: 0o600 });
      };
      const remove = async () => {
        removed = true;
        this.mine.delete(dir);
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => { /* benign: its secrets no longer work, and the next start sweeps it */ });
      };
      this.mine.add(dir);
      try {
        await write();
        return {
          launcher, settings, remove,
          // WHY: temporary folders are cleaned by the system; a chat open for days still needs its tools when agy is restarted.
          ensure: async () => {
            // WHY both: a cleaner goes by a file's age and can take either one alone.
            if (removed || await Promise.all([launcher, settings].map((f) => fs.promises.access(f))).then(() => true, () => false)) return;
            await write();
            if (removed) await remove(); // closed while it was being written
          },
        };
      } catch (error) { failure = error; await remove(); }
    }
    throw failure;
  }

  /** At app start: remove what a crashed run left. A folder of another running copy of the app stays. Never throws. */
  async sweep(): Promise<void> {
    for (const root of this.roots()) {
      const base = await this.base(root);
      for (const name of await fs.promises.readdir(base).catch(() => [] as string[])) {
        const pid = Number(ENTRY.exec(name)?.[1]);
        const dir = path.join(base, name);
        if (!pid || this.mine.has(dir) || this.opts.isMine?.(dir)) continue;
        // WHY our own number counts as left over: a number is reused, and what this run made is in `mine`.
        if (pid !== process.pid && isRunning(pid)) continue;
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { /* benign: its secrets stopped working with that run */ });
      }
    }
  }
}

const real = (p: string): Promise<string> => fs.promises.realpath(p).catch(() => path.resolve(p));
function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}
function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
