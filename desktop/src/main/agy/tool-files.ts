// The private file carrying tool servers' settings and secrets. A file because agy stores everything it is handed for a server in
// its saved chat in plain text for good, so it gets only the PATH. Owner-only, outside the project and agy's folders, removed (and
// its secrets revoked) when the chat closes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from '../atomic-write';
import { ensurePrivateTempDir } from '../private-temp-dir';
import { isAlive, isInside } from './helpers';

/** One tool server's start-up settings, as the app's deploy functions make them. */
export interface ToolServerConfig { command: string; args: string[]; env?: Record<string, string> }

/** `node launcher.cjs <file> <name>` puts the settings in the environment and becomes the server, so servers stay unchanged. */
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
  /** Absent (tests) = the name ending lasts for this object only. */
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

  /** One random ending per installation. Fixed because agy keeps a folder per server name forever; random because a person's own
   *  `youcoded` server would otherwise be judged as ours. */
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

  /** The login session's folder first (outside home, private, emptied at logout); app data last. */
  private roots(): string[] {
    return this.opts.privateRoots ?? [process.env.XDG_RUNTIME_DIR, os.tmpdir(), this.opts.dataDir].filter((d): d is string => !!d);
  }
  private async base(root: string): Promise<string> { return path.join(root, `youcoded-tools-${await this.nameEnding()}`); }

  /** Write the file for one chat. Throws when no private place could be used. */
  async create(cwd: string, servers: Record<string, ToolServerConfig>): Promise<ChatToolFile> {
    const project = await real(cwd);
    const roots = this.roots();
    const outside: string[] = [];
    for (const root of roots) if (!isInside(project, await real(root))) outside.push(root);
    let failure: unknown = new Error('no private folder');
    // Inside the project only if there is nowhere else.
    for (const root of outside.length ? outside : roots) {
      const dir = path.join(await this.base(root), `${process.pid}-${randomBytes(4).toString('hex')}`);
      // .cjs: a parent package.json with "type": "module" would break `require`.
      const launcher = path.join(dir, 'launcher.cjs');
      const settings = path.join(dir, 'servers.json');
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
          // The system cleans temp folders under long-open chats.
          ensure: async () => {
            // A cleaner can take either alone.
            if (removed || await Promise.all([launcher, settings].map((f) => fs.promises.access(f))).then(() => true, () => false)) return;
            await write();
            if (removed) await remove(); // closed while it was being written
          },
        };
      } catch (error) { failure = error; await remove(); }
    }
    throw failure;
  }

  /** Removes a crashed run's leftovers, not another running copy's. Never throws. */
  async sweep(): Promise<void> {
    for (const root of this.roots()) {
      const base = await this.base(root);
      for (const name of await fs.promises.readdir(base).catch(() => [] as string[])) {
        const pid = Number(ENTRY.exec(name)?.[1]);
        const dir = path.join(base, name);
        if (!pid || this.mine.has(dir) || this.opts.isMine?.(dir)) continue;
        // Our own pid = leftover (reused); this run's are in `mine`.
        if (pid !== process.pid && isAlive(pid)) continue;
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { /* benign: its secrets stopped working with that run */ });
      }
    }
  }
}

const real = (p: string): Promise<string> => fs.promises.realpath(p).catch(() => path.resolve(p));
