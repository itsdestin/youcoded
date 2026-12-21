// `agy plugin list --json`: Antigravity's own, documented list of its plugins (skills.md cites it), for "What the assistant was given".
// WHY a file of its own: agy-context.ts also runs inside the discovery worker, which must not load the process runner.
import os from 'node:os';
import { buildAgyEnv } from './acp-client';
import { parseAgyPluginList, type AgyPluginInfo } from './agy-context';
import { runAgyPlugin, type AgyRunner } from './plugin-runner';

/** Limit for the one command. It queues behind any running `agy plugin` command (plugin-runner.ts), and a chat never waits on it. */
const LIST_TIMEOUT_MS = 20_000;

/** The plugins agy reports, or null when it could not say (the command failed, timed out, or printed another shape). Never throws. */
export async function listAgyPlugins(agyPath: string, run: AgyRunner = runAgyPlugin, home: string = os.homedir()): Promise<AgyPluginInfo[] | null> {
  // WHY through the same runner as the skills sync: it rewrites the files this command reads, and the runner takes one at a time.
  const done = await run(agyPath, ['plugin', 'list', '--json'], buildAgyEnv(process.env), home, LIST_TIMEOUT_MS);
  return done.code === 0 ? parseAgyPluginList(done.stdout) : null;
}
