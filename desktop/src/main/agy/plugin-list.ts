// `agy plugin list --json`: Antigravity's own, documented list of its plugins (skills.md cites it), for "What the assistant was given".
// WHY a file of its own: agy-context.ts also runs inside the discovery worker, which must not load the process runner.
import { buildAgyEnv } from './acp-client';
import { parseAgyPluginList, type AgyPluginInfo } from './agy-context';
import { runAgyPlugin, type AgyRunner } from './plugin-runner';

/** Limit for the one command. It queues behind any running `agy plugin` command (plugin-runner.ts), and a chat never waits on it. */
const LIST_TIMEOUT_MS = 20_000;

/** The plugins agy reports for a chat in `cwd`, or null when it could not say (the command failed, timed out, or printed another shape).
 *  Never throws; each failure is logged. WHY run in the chat's folder: agy also lists plugins kept in the project (`.agents/plugins/`). */
export async function listAgyPlugins(agyPath: string, cwd: string, run: AgyRunner = runAgyPlugin, log?: (message: string, data?: Record<string, unknown>) => void): Promise<AgyPluginInfo[] | null> {
  // WHY through the same runner as the skills sync: it rewrites the files this command reads, and the runner takes one at a time.
  const done = await run(agyPath, ['plugin', 'list', '--json'], buildAgyEnv(process.env), cwd, LIST_TIMEOUT_MS);
  if (done.code !== 0) { log?.('antigravity plugin list failed', { code: done.code }); return null; }
  const list = parseAgyPluginList(done.stdout);
  if (!list) log?.('antigravity plugin list printed an unexpected shape'); // never what it printed: the log goes with bug reports
  return list;
}
