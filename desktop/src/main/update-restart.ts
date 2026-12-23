// "Restart to update": ask about open chats, do any password step, then quit the ordinary way so the unsaved-files
// gate runs. Effects are injected so tests can pin the order.
import type { UpdateLaunchResult, UpdateRestartResult } from '../shared/update-install-types';
import { UpdateInstallError } from './update-installer';
import type { UpdateService } from './update-service';

export type RestartResult = UpdateRestartResult;

export interface RestartDeps {
  service: () => Pick<UpdateService, 'planRestart' | 'launchInteractive' | 'startMacRootHelper' | 'openDiskImage' | 'confirmInstallReady' | 'releaseLaunch'>;
  /** Every session in every window (the prompt counts them all). */
  allSessionIds: () => string[];
  /** Ask the MAIN window, under the update's OWN request key (not any window's close slot). */
  ask: (sessions: number) => Promise<{ close: boolean; reopen?: boolean }>;
  /** A whole-app shutdown has begun (runShutdown). */
  shuttingDown: () => boolean;
  /** Quit through the normal path; untracks after the gate; `installsAtExit` false = already installed. */
  quitForUpdate: (untrack: string[], installsAtExit: boolean) => void;
}

/** "Restart now" after a setting that needs one: the same question about open chats, then an ordinary restart. */
export function createRestartNow(deps: Pick<RestartDeps, 'allSessionIds' | 'shuttingDown'> & {
  /** `from` is the window that pressed it, so the question appears there. */
  ask: (sessions: number, from?: unknown) => Promise<{ close: boolean; reopen?: boolean }>;
  restart: (untrack: string[]) => void;
}): (from?: unknown) => Promise<void> {
  let running: Promise<void> | null = null;

  async function run(from?: unknown): Promise<void> {
    if (deps.shuttingDown()) return;
    const count = deps.allSessionIds().length;
    let reopen = true;
    if (count > 0) {
      const answer = await deps.ask(count, from);
      if (!answer.close) return;
      reopen = !!answer.reopen;
    }
    // A quit that began meanwhile is not turned into a restart.
    if (deps.shuttingDown()) return;
    deps.restart(reopen ? [] : deps.allSessionIds());
  }

  return (from) => {
    if (!running) running = run(from).finally(() => { running = null; });
    return running;
  };
}

export function createRestartToUpdate(deps: RestartDeps): () => Promise<RestartResult> {
  let running: Promise<RestartResult> | null = null;

  async function finishInteractive(result: UpdateLaunchResult, untrack: () => string[]): Promise<RestartResult> {
    if (!result.success) throw new UpdateInstallError(result.error, result.output);
    if ('fallback' in result && result.fallback === 'manual') return { restarting: false, fallback: { kind: 'manual', command: result.command, filePath: result.filePath } };
    if ('fallback' in result && result.fallback === 'browser') return { restarting: false, fallback: { kind: 'browser' } };
    // Already shutting down: free the launch lock.
    if (deps.shuttingDown()) { deps.service().releaseLaunch(); return { restarting: false }; }
    // The installer already ran.
    deps.quitForUpdate(untrack(), false);
    return { restarting: true };
  }

  async function run(): Promise<RestartResult> {
    if (deps.shuttingDown()) return { restarting: false };
    const svc = deps.service();
    // Checks come BEFORE any question: a pulled release must not cost a prompt.
    const plan = await svc.planRestart();
    if (plan.kind === 'none') return { restarting: false };

    const count = deps.allSessionIds().length;
    let reopen = true;
    if (count > 0) {
      const answer = await deps.ask(count);
      if (!answer.close) return { restarting: false };
      reopen = !!answer.reopen;
    }
    // A quit that began meanwhile proceeds without the update.
    if (deps.shuttingDown()) return { restarting: false };
    // Read AFTER the answer: chats may have moved or started.
    const untrack = () => (reopen ? [] : deps.allSessionIds());

    if (plan.kind === 'interactive' || plan.kind === 'linux-package') {
      // The password or system prompt happens here.
      return finishInteractive(await svc.launchInteractive(), untrack);
    }
    if (plan.macPassword) {
      const started = await svc.startMacRootHelper();
      if (started !== 'started') {
        await svc.openDiskImage(); // password cancelled or failed; the app keeps running
        return { restarting: false };
      }
      if (deps.shuttingDown()) return { restarting: false }; // the root helper waits for the go file that never comes
    }
    // Throws now if the install cannot be prepared, rather than reopening the old version silently.
    await svc.confirmInstallReady();
    if (deps.shuttingDown()) return { restarting: false };
    deps.quitForUpdate(untrack(), true);
    return { restarting: true };
  }

  return () => {
    // One Restart at a time: a second press joins the first instead of asking and quitting twice.
    if (!running) running = run().finally(() => { running = null; });
    return running;
  };
}
