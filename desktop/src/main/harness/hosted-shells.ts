/** The background commands of every chat on this host: one ShellRegistry each, the saved records that survive
 *  a restart, and the kills still settling after a close. */
import type { ShellEvent, ShellRunView, InjectedMeta } from '../../shared/types';
import type { NativeHome } from '../native-home';
import { log } from '../logger';
import type { RunningCalls } from './askpass/running-calls';
import { readPersistedShells, ShellSidecar } from './shell-sidecar';
import { ShellRegistry, persistedRunViews, formatFinishedNotice, formatLongRunningNotice, NOTICE_TAIL_LINES, type ShellRun } from './shell-registry';

export interface HostedShellsDeps {
  nativeHome?: NativeHome;
  runningCalls: RunningCalls;
  wipeUpfront(toolCallId: string): void;
  isLive(sessionId: string): boolean;
  changed(event: ShellEvent): void;
  /** A finished or long-running command, to be told to the conversation at its next safe gap. */
  notice(sessionId: string, text: string, meta: InjectedMeta, whyDropped: string): void;
}

export class HostedShells {
  /** Host-owned, not on the session: a takeover or session exit destroys the session but its commands keep running and
   *  still need an owner. */
  private registries = new Map<string, ShellRegistry>();
  /** Saved-command writers, per root chat; flushed at quit. */
  private sidecars = new Map<string, ShellSidecar>();
  /** Restores in flight; opening a chat waits for them. */
  private restores = new Map<string, Promise<void>>();
  /** Closed chats whose kill is still escalating, so quit can still reach a process ignoring SIGTERM. */
  private draining = new Set<ShellRegistry>();

  constructor(private deps: HostedShellsDeps) {}

  get(sessionId: string): ShellRegistry | undefined { return this.registries.get(sessionId); }

  /** Created on first use and kept across destroy({ keepShells }). */
  registryFor(sessionId: string, cwd?: string): ShellRegistry {
    const existing = this.registries.get(sessionId);
    if (existing) return existing;
    // Only root chats save records; a helper's commands die with it.
    const sidecar = this.deps.nativeHome && cwd ? new ShellSidecar(this.deps.nativeHome, cwd, sessionId) : undefined;
    const registry = new ShellRegistry(sessionId, {
      sidecar,
      // wipeUpfront is called late, so the password service attached after construction is seen.
      runningCalls: this.deps.runningCalls,
      wipeUpfront: (toolCallId) => this.deps.wipeUpfront(toolCallId),
    });
    registry.on('change', (run: ShellRunView) => this.deps.changed({ sessionId, run }));
    registry.on('exit', (run: ShellRun) => this.onShellExit(sessionId, registry, run));
    registry.on('long-running', (run: ShellRun, elapsedMs: number) => this.onShellLongRunning(sessionId, run, elapsedMs));
    this.registries.set(sessionId, registry);
    if (sidecar && this.deps.nativeHome && cwd) {
      this.sidecars.set(sessionId, sidecar);
      // Restores the last run's commands. restoreReady makes the assistant's lookups wait too.
      const home = this.deps.nativeHome;
      this.restores.set(sessionId, registry.restoreReady = readPersistedShells(home, cwd, sessionId)
        .then((records) => registry.restoreFrom(records))
        .then(() => undefined)
        .catch((err) => log('WARN', 'NativeSessionHost', 'could not restore saved background commands', { sessionId, error: String(err) })));
    }
    return registry;
  }

  /** A run still going at the 5 and 15 minute marks is reported once each. 'shell-running', not 'shell', so it is never
   *  read as finished; dropped at delivery if it has ended. */
  private onShellLongRunning(sessionId: string, run: ShellRun, elapsedMs: number): void {
    if (run.status !== 'running') return;
    this.deps.notice(
      sessionId,
      formatLongRunningNotice(run, elapsedMs),
      { kind: 'shell-running', runs: [{ shellId: run.shellId, toolUseId: run.toolUseId, elapsedMs }] },
      'a background command was still running after its conversation was closed — the notice has nowhere left to be delivered',
    );
  }

  /** A finished run is reported once. KillShell's result is its own notice; close and quit have nobody to tell. A user
   *  Stop is reported. */
  private onShellExit(sessionId: string, registry: ShellRegistry, run: ShellRun): void {
    if (run.reported) return;
    if (run.stopReason && run.stopReason !== 'user') return;
    run.reported = true;
    this.deps.notice(
      sessionId,
      formatFinishedNotice(run, registry.tailText(run, NOTICE_TAIL_LINES)),
      { kind: 'shell', runs: [{ shellId: run.shellId, toolUseId: run.toolUseId, exitCode: run.exitCode, stopReason: run.stopReason, elapsedMs: (run.endedAt ?? Date.now()) - run.startedAt, logPath: run.logPath }] },
      'a background command finished after its conversation was closed — the notice has nowhere left to be delivered',
    );
  }

  // Closing a chat stops its commands. An orphan kept by an earlier takeover is stopped when its chat is finally
  // closed here.
  release(sessionId: string): void {
    const reg = this.registries.get(sessionId);
    if (reg) {
      this.registries.delete(sessionId);
      this.restores.delete(sessionId);
      this.draining.add(reg);
      // Signals go at once; only the wait is deferred, so closing never stalls.
      void reg.killAll('conversation-closed')
        .catch((err) => log('WARN', 'NativeSessionHost', 'killAll on destroy failed', { sessionId, error: String(err) }))
        .finally(() => {
          this.draining.delete(reg);
          // Writes and releases the closed chat's file; a reopen's new writer is left alone.
          const sidecar = this.sidecars.get(sessionId);
          if (sidecar) {
            void sidecar.flush()
              .catch((err) => log('WARN', 'NativeSessionHost', 'saved-commands flush on close failed', { sessionId, error: String(err) }))
              .finally(() => { if (this.sidecars.get(sessionId) === sidecar) this.sidecars.delete(sessionId); });
          }
        });
    }
  }

  /** The card's Stop button; works between turns. */
  async kill(sessionId: string, shellId: string): Promise<{ ok: true } | { ok: false; reason: 'not-live' | 'unknown-shell' | 'not-running' }> {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return { ok: false, reason: 'not-live' };
    // statusOf also knows commands restored after a restart.
    const status = reg.statusOf(shellId);
    if (!status) return { ok: false, reason: 'unknown-shell' };
    if (status !== 'running') return { ok: false, reason: 'not-running' };
    await reg.kill(shellId, 'user');
    return { ok: true };
  }

  /** For replay: the transcript says nothing about a run's current state. */
  runsFor(sessionId: string): ShellRunView[] {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return [];
    return [...reg.restoredViews(), ...reg.list().map((r) => reg.toView(r))];
  }

  /** After the saved records are in, so a first open is not missing them. */
  async runsForAsync(sessionId: string): Promise<ShellRunView[]> {
    await this.restores.get(sessionId);
    return this.runsFor(sessionId);
  }

  /** Saved commands of a chat not live here, read-only. */
  async persistedRunsFor(sessionId: string, cwd: string): Promise<ShellRunView[]> {
    if (this.deps.isLive(sessionId) || !this.deps.nativeHome) return this.runsForAsync(sessionId);
    return persistedRunViews(await readPersistedShells(this.deps.nativeHome, cwd, sessionId));
  }

  /** App quit: kill every command without grace, then save what was recorded. Each wait is bounded. */
  async closeAll(): Promise<void> {
    // SIGKILL at once: a deferred escalation would never fire.
    const quitKills: Promise<unknown>[] = [];
    for (const [id, reg] of this.registries) {
      quitKills.push(reg.killAll('app-quit', { graceMs: 0 }).catch((err) => log('WARN', 'NativeSessionHost', 'killAll on quit failed', { sessionId: id, error: String(err) })));
    }
    this.registries.clear();
    for (const reg of this.draining) {
      quitKills.push(reg.killAll('app-quit', { graceMs: 0 }).catch(() => { /* benign: already gone */ }));
    }
    this.draining.clear();
    // Let exits land, then save the records. Bounded so a stuck disk cannot block quitting.
    await Promise.race([Promise.allSettled(quitKills), new Promise<void>((res) => setTimeout(res, 3_000).unref())]);
    await Promise.race([
      Promise.allSettled([...this.sidecars.values()].map((sc) => sc.flush())),
      new Promise<void>((res) => setTimeout(res, 3_000).unref()),
    ]);
    this.sidecars.clear();
    this.restores.clear();
  }
}
