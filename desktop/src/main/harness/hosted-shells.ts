/**
 * The background commands of every conversation on this host: one ShellRegistry per chat, the
 * saved records that survive a restart, and the kills still settling after a close.
 */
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
  /** G-1: one ShellRegistry per session id, HOST-owned. Why not on the
   *  HarnessSession: a remote takeover and the session-exit backstop destroy
   *  the session but must leave its commands running (D2) — those runs still
   *  need an owner that can kill them at app quit and re-attach them if the
   *  same conversation is resumed in this process. */
  private registries = new Map<string, ShellRegistry>();
  /** D2: the on-disk record writer per root conversation (flushed at app quit). */
  private sidecars = new Map<string, ShellSidecar>();
  /** D2/D3: in-flight restore of a conversation's saved commands, awaited by session:open. */
  private restores = new Map<string, Promise<void>>();
  /** G-1: registries whose conversation was closed and whose kill is still in
   *  flight. Why a second collection: a close sends SIGTERM and escalates to
   *  SIGKILL two seconds later, but the registry leaves shellRegistries at
   *  once — so quitting the app inside that window left a process that ignores
   *  SIGTERM alive with nothing left to reach it. destroyAll sweeps this too. */
  private draining = new Set<ShellRegistry>();

  constructor(private deps: HostedShellsDeps) {}

  get(sessionId: string): ShellRegistry | undefined { return this.registries.get(sessionId); }

  /** G-1: the registry for a session id — created on first use, kept across
   *  destroy({keepShells}) so a taken-over conversation's runs stay owned. */
  registryFor(sessionId: string, cwd?: string): ShellRegistry {
    const existing = this.registries.get(sessionId);
    if (existing) return existing;
    // D2: a root conversation saves one small record per background command next
    // to its other files, so a restart can show real outcomes. Specialist
    // children (no cwd passed) die with their parent and are not saved.
    const sidecar = this.deps.nativeHome && cwd ? new ShellSidecar(this.deps.nativeHome, cwd, sessionId) : undefined;
    const registry = new ShellRegistry(sessionId, {
      sidecar,
      // admin-password design §2.3/§6/§7/§11 task 5: the SAME RunningCalls
      // instance tools/bash.ts's own foreground spawn path registers into,
      // and the SAME `wipeUpfront` the tool layer calls — kept as a bound
      // closure (not the whole service) so a session created before
      // attachAdminPassword() ever ran still reads whatever gets attached
      // LATER, exactly like `adminPasswordService`'s own settable-field
      // reasoning above.
      runningCalls: this.deps.runningCalls,
      wipeUpfront: (toolCallId) => this.deps.wipeUpfront(toolCallId),
    });
    // One event per change, straight to ipc-handlers' listener (same shape as
    // 'specialists-event'): sendForSession + remote buffer/broadcast live there.
    registry.on('change', (run: ShellRunView) => this.deps.changed({ sessionId, run }));
    registry.on('exit', (run: ShellRun) => this.onShellExit(sessionId, registry, run));
    registry.on('long-running', (run: ShellRun, elapsedMs: number) => this.onShellLongRunning(sessionId, run, elapsedMs));
    this.registries.set(sessionId, registry);
    if (sidecar && this.deps.nativeHome && cwd) {
      this.sidecars.set(sessionId, sidecar);
      // D2/D3: bring in what the last run saved (finished outcomes; re-attached process groups). Async; session:open waits for
      // this before answering. WHY (card #220): registry.restoreReady makes the assistant's command lookups wait too.
      const home = this.deps.nativeHome;
      this.restores.set(sessionId, registry.restoreReady = readPersistedShells(home, cwd, sessionId)
        .then((records) => registry.restoreFrom(records))
        .then(() => undefined)
        .catch((err) => log('WARN', 'NativeSessionHost', 'could not restore saved background commands', { sessionId, error: String(err) })));
    }
    return registry;
  }

  /** The proactive half of the anti-poll rule (LONG_RUN_NOTICE_MS): a run
   *  that is STILL going at the 5- and 15-minute marks is reported once each,
   *  through the same idle-boundary lane as a finished notice — never
   *  mid-turn. Its meta is the 'shell-running' kind, NOT 'shell': this is not
   *  a completion, so the reducer must never fold it into a Bash card as one;
   *  runNotice labels it `injected: 'shell-running'`, which the renderer shows
   *  as a plain "System message" note. Re-checked at delivery (drainDeliveries)
   *  too: a run that finished while this sat queued behind a busy turn is
   *  dropped rather than announced as still running. */
  private onShellLongRunning(sessionId: string, run: ShellRun, elapsedMs: number): void {
    if (run.status !== 'running') return;
    this.deps.notice(
      sessionId,
      formatLongRunningNotice(run, elapsedMs),
      { kind: 'shell-running', runs: [{ shellId: run.shellId, toolUseId: run.toolUseId, elapsedMs }] },
      'a background command was still running after its conversation was closed — the notice has nowhere left to be delivered',
    );
  }

  /** G-1: a finished run becomes a notice at the next idle
   *  boundary. KillShell's own result is its notice (no second one);
   *  'conversation-closed' and 'app-quit' have no session left to tell. A
   *  user Stop IS reported — the model must learn its server is gone. */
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

  // G-1 (D2): closing the conversation kills its background commands and
  // says so on the card. The holder-takeover and session-exit paths pass
  // keepShells — the conversation is still open, just somewhere else — and
  // the registry stays in the map so destroyAll can still reach it. Placed
  // before the not-live early return so an orphaned registry is killed when
  // its conversation is finally closed on this device.
  release(sessionId: string): void {
    const reg = this.registries.get(sessionId);
    if (reg) {
      this.registries.delete(sessionId);
      this.restores.delete(sessionId);
      // Held until the kill settles so app-quit can still reach a process
      // that is ignoring SIGTERM inside the 2 s escalation window.
      this.draining.add(reg);
      // Signals are sent synchronously; only the exit wait is deferred —
      // closing a tab must not stall on a stubborn process.
      void reg.killAll('conversation-closed')
        .catch((err) => log('WARN', 'NativeSessionHost', 'killAll on destroy failed', { sessionId, error: String(err) }))
        .finally(() => {
          this.draining.delete(reg);
          // Review F11: the closed conversation's saved-commands file is written out and
          // released (it was kept until quit). A reopen in the meantime owns a NEW sidecar,
          // which the identity check leaves alone.
          const sidecar = this.sidecars.get(sessionId);
          if (sidecar) {
            void sidecar.flush()
              .catch((err) => log('WARN', 'NativeSessionHost', 'saved-commands flush on close failed', { sessionId, error: String(err) }))
              .finally(() => { if (this.sidecars.get(sessionId) === sidecar) this.sidecars.delete(sessionId); });
          }
        });
    }
  }

  /** G-1: the card's Stop button (native:kill-shell). Not gated on a live
   *  session's turn state — a run outlives turns by design. */
  async kill(sessionId: string, shellId: string): Promise<{ ok: true } | { ok: false; reason: 'not-live' | 'unknown-shell' | 'not-running' }> {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return { ok: false, reason: 'not-live' };
    // statusOf also knows commands re-attached after a restart (D3), which have
    // no live ShellRun object but can still be stopped.
    const status = reg.statusOf(shellId);
    if (!status) return { ok: false, reason: 'unknown-shell' };
    if (status !== 'running') return { ok: false, reason: 'not-running' };
    await reg.kill(shellId, 'user');
    return { ok: true };
  }

  /** G-1: every run record for a live session, for TRANSCRIPT_REPLAY — the
   *  transcript itself says nothing about a run's current state (same reason
   *  specialistRunsFor exists). */
  runsFor(sessionId: string): ShellRunView[] {
    const reg = this.registries.get(sessionId);
    if (!reg || !this.deps.isLive(sessionId)) return [];
    // Commands carried over from before a restart ride along (restored: true).
    return [...reg.restoredViews(), ...reg.list().map((r) => reg.toView(r))];
  }

  /** shellRunsFor once the saved records of a just-resumed conversation have been
   *  taken in (what session:open answers with, so a first open is never missing them). */
  async runsForAsync(sessionId: string): Promise<ShellRunView[]> {
    await this.restores.get(sessionId);
    return this.runsFor(sessionId);
  }

  /** D4: the saved commands of a conversation that is NOT live on this host
   *  (e.g. opened on a phone while closed here) — real outcomes from disk, with a
   *  still-running process reported as running. Read-only: Stop needs the
   *  conversation open. `cwd` comes from the caller's session record. */
  async persistedRunsFor(sessionId: string, cwd: string): Promise<ShellRunView[]> {
    if (this.deps.isLive(sessionId) || !this.deps.nativeHome) return this.runsForAsync(sessionId);
    return persistedRunViews(await readPersistedShells(this.deps.nativeHome, cwd, sessionId));
  }

  /** App quit: kill every command without grace, then save what was recorded. Each wait is bounded. */
  async closeAll(): Promise<void> {
    // G-1 (D2): app quit stops every background command with the honest
    // reason. SIGKILL at once: the process is exiting and a deferred
    // escalation timer would never fire.
    const quitKills: Promise<unknown>[] = [];
    for (const [id, reg] of this.registries) {
      quitKills.push(reg.killAll('app-quit', { graceMs: 0 }).catch((err) => log('WARN', 'NativeSessionHost', 'killAll on quit failed', { sessionId: id, error: String(err) })));
    }
    this.registries.clear();
    // A conversation closed seconds ago is still escalating SIGTERM->SIGKILL;
    // finish the job now rather than let the escalation timer die with us.
    for (const reg of this.draining) {
      quitKills.push(reg.killAll('app-quit', { graceMs: 0 }).catch(() => { /* benign: already gone */ }));
    }
    this.draining.clear();
    // D2: let the exits land in the registries (SIGKILL is immediate) and then
    // get every saved record onto disk, so the next start reports "stopped when
    // the app quit" from fact. Bounded: a stuck disk must not hold up quitting.
    await Promise.race([Promise.allSettled(quitKills), new Promise<void>((res) => setTimeout(res, 3_000).unref())]);
    await Promise.race([
      Promise.allSettled([...this.sidecars.values()].map((sc) => sc.flush())),
      new Promise<void>((res) => setTimeout(res, 3_000).unref()),
    ]);
    this.sidecars.clear();
    this.restores.clear();
  }
}
