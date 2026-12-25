// `agy plugin list --json`. Its own file because agy-context.ts also runs in the discovery worker, which must not load the runner.
import { buildAgyEnv } from './acp-client';
import { parseAgyPluginList, type AgyPluginInfo } from './agy-context';
import { runAgyPlugin, type AgyRunner } from './plugin-runner';

/** It queues behind other `agy plugin` commands; no chat waits on it. */
const LIST_TIMEOUT_MS = 20_000;

/** Null when it could not say; never throws. Run in the chat's folder so project plugins are listed. */
export async function listAgyPlugins(agyPath: string, cwd: string, run: AgyRunner = runAgyPlugin, log?: (message: string, data?: Record<string, unknown>) => void): Promise<AgyPluginInfo[] | null> {
  // Same one-at-a-time runner as the skills sync, which rewrites the files this reads.
  const done = await run(agyPath, ['plugin', 'list', '--json'], buildAgyEnv(process.env), cwd, LIST_TIMEOUT_MS);
  if (done.code !== 0) { log?.('antigravity plugin list failed', { code: done.code }); return null; }
  const list = parseAgyPluginList(done.stdout);
  if (!list) log?.('antigravity plugin list printed an unexpected shape'); // never what it printed: the log goes with bug reports
  return list;
}
