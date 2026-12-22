// Every chat's background commands on this host: registries, saved records, kills settling after close.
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
  // Told at the next safe gap.
  notice(sessionId: string, text: string, meta: InjectedMeta, whyDropped: string): void;
}

export class HostedShells {
  // Host-owned: destroying a session leaves its commands running and owned.
  private registries = new Map<string, ShellRegistry>();
  // Per root chat; flushed at quit.
  private sidecars = new Map<string, ShellSidecar>();
  // Opening a chat waits for restores.
  private restores = new Map<string, Promise<void>>();
  // Kills still escalating, so quit can reach a process ignoring SIGTERM.
  private draining = new Set<ShellRegistry>();

  constructor(private deps: HostedShellsDeps) {}

  get(sessionId: string): ShellRegistry | undefined { return this.registries.get(sessionId); }

  // Kept across destroy({ keepShells }).
  registryFor(sessionId: string, cwd?: string): ShellRegistry {
    const existing = this.registries.get(sessionId);
    if (existing) return existing;
    // Only root chats save records; a helper's commands die with it.
    const sidecar = this.deps.nativeHome && cwd ? new ShellSidecar(this.deps.nativeHome, cwd, sessionId) : undefined;
    const registry = new ShellRegistry(sessionId, {
      sidecar,
      // wipeUpfront is called late, so a password service attached later is seen.
      runningCalls: this.deps.runningCalls,
      wipeUpfront: (toolCallId) => this.deps.wipeUpfront(toolCallId),
    });
    registry.on('change', (run: ShellRunView) => this.deps.changed({ sessionId, run }));
    registry.on('exit', (run: ShellRun) => this.onShellExit(sessionId, registry, run));
    registry.on('long-running', (run: ShellRun, elapsedMs: number) => this.onShellLongRunning(sessionId, run, elapsedMs));
    this.registries.set(sessionId, registry);
    if (sidecar && this.deps.nativeHome && cwd) {
      this.sidecars.set(sessionId, sidecar);
      // restoreReady makes the assistant's lookups wait.
      const home = this.deps.nativeHome;
      this.restores.set(sessionId, registry.restoreReady = readPersistedShells(home, cwd, sessionId)
        .then((records) => registry.restoreFrom(records))
        .then(() => undefined)
        .catch((err) => log('WARN', 'NativeSessionHost', 'could not restore saved background commands', { sessionId, error: String(err) })));
    }
    return registry;
  }

  // 'shell-running', not 'shell', so it is never read as finished; dropped if ended by delivery.
  private onShellLongRunning(sessionId: string, run: ShellRun, elapsedMs: number): void {
    if (run.status !== 'running') return;
    this.deps.notice(
      sessionId,
      formatLongRunningNotice(run, elapsedMs),
      { kind: 'shell-running', runs: [{ shellId: run.shellId, toolUseId: run.toolUseId, elapsedMs }] },
      'a background command was still running after its conversation was closed — the notice has nowhere left to be delivered',
    );
  }

  // Reported once. KillShell, close and quit have nobody to tell; a user Stop does.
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

  // Also stops an orphan kept by an earlier takeover.
  release(sessionId: string): void {
    const reg = this.registries.get(sessionId);
    if (reg) {
      this.registries.delete(sessionId);
      this.restores.delete(sessionId);
      this.draining.add(reg);
      // Signals go at once; only the wait is deferred.
      void reg.killAll('conversation-closed')
        .catch((err) => log('WARN', 'NativeSessionHost', 'killAll on destroy failed', { sessionId, error: String(err) }))
        .finally(() => {
          this.draining.delete(reg);
          // Leaves a reopen's new writer alone.
          const sidecar = this.sidecars.get(sessionId);
          if (sidecar) {
            void sidecar.flush()
              .catch((err) => log('WARN', 'NativeSessionHost', 'saved-commands flush on close failed', { sessionId, error: String(err) }))
              .finally(() => { if (this.sidecars.get(sessionId) === sidecar) this.sidecars.delete(sessionId); });
          }
        });
    }
  }

  // The card's Stop button; works between turns.
  async kill(sessionId: string, shellId: string): Promise<{ ok: true } | { ok: false; reason: 'not-live' | 'unknown-shell' | 'not-running' }> {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return { ok: false, reason: 'not-live' };
    // statusOf also knows restored commands.
    const status = reg.statusOf(shellId);
    if (!status) return { ok: false, reason: 'unknown-shell' };
    if (status !== 'running') return { ok: false, reason: 'not-running' };
    await reg.kill(shellId, 'user');
    return { ok: true };
  }

  // For replay: the transcript says nothing about current state.
  runsFor(sessionId: string): ShellRunView[] {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return [];
    return [...reg.restoredViews(), ...reg.list().map((r) => reg.toView(r))];
  }

  // After saved records load.
  async runsForAsync(sessionId: string): Promise<ShellRunView[]> {
    await this.restores.get(sessionId);
    return this.runsFor(sessionId);
  }

  // Read-only.
  async persistedRunsFor(sessionId: string, cwd: string): Promise<ShellRunView[]> {
    if (this.deps.isLive(sessionId) || !this.deps.nativeHome) return this.runsForAsync(sessionId);
    return persistedRunViews(await readPersistedShells(this.deps.nativeHome, cwd, sessionId));
  }

  // App quit: kill without grace, then save. Each wait is bounded.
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
    // Bounded so a stuck disk cannot block quitting.
    await Promise.race([Promise.allSettled(quitKills), new Promise<void>((res) => setTimeout(res, 3_000).unref())]);
    await Promise.race([
      Promise.allSettled([...this.sidecars.values()].map((sc) => sc.flush())),
      new Promise<void>((res) => setTimeout(res, 3_000).unref()),
    ]);
    this.sidecars.clear();
    this.restores.clear();
  }
}
