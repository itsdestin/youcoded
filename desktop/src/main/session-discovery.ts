// Session setup scans user-controlled trees synchronously, so it runs in a worker.
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { SessionContext, SkillEntry } from '../shared/types';
import type { AgyDisk, AgyPluginInfo } from './agy/agy-context';

export type DiscoveryJob = { kind: 'skills'; cwd: string } | { kind: 'claude-context'; cwd: string; modelLabel: string | null }
  | { kind: 'agy-context'; cwd: string; home: string; plugins: AgyPluginInfo[] };
type DiscoveryValue = SkillEntry[] | SessionContext | AgyDisk;
export type DiscoveryReply = { ok: true; value: DiscoveryValue } | { ok: false; error: string };
interface DiscoveryWorker {
  on(event: 'message', cb: (reply: DiscoveryReply) => void): unknown;
  on(event: 'error' | 'exit', cb: (...args: any[]) => void): unknown;
  terminate(): Promise<unknown> | void;
  unref?(): void;
}

export function createSessionDiscovery(options: { spawn?: (job: DiscoveryJob) => DiscoveryWorker; timeoutMs?: number; stopTimeoutMs?: number } = {}) {
  const spawn = options.spawn ?? ((job: DiscoveryJob) => new Worker(path.join(__dirname, 'session-discovery-worker.js'), { workerData: job }));
  // A broken or network-mounted plugin must not hold the queue forever.
  const timeoutMs = options.timeoutMs ?? 30_000;
  const stopTimeoutMs = options.stopTimeoutMs ?? 1000;
  let stopping: DiscoveryWorker | null = null;
  const pending = new Map<string, Promise<DiscoveryValue>>();
  let tail: Promise<unknown> = Promise.resolve();

  function run(job: DiscoveryJob): Promise<DiscoveryValue> {
    const key = JSON.stringify(job);
    const existing = pending.get(key);
    if (existing) return existing;
    // Serialize: restoring many chats must not spawn a worker per tab. Only simultaneous
    // identical jobs share a result, so later sessions see new skills.
    const task = tail.then(() => new Promise<DiscoveryValue>((resolve, reject) => {
      if (stopping) { reject(new Error('Session discovery is still stopping a previous worker. Try again in a moment.')); return; }
      let worker: DiscoveryWorker;
      try { worker = spawn(job); } catch (error) { reject(error); return; }
      let settled = false;
      let exited = false;
      const finish = (reply: DiscoveryReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // terminate() can block on filesystem I/O: bound the caller's wait but hold the slot until
        // exit, so stuck workers do not pile up.
        stopping = worker;
        worker.unref?.();
        let returned = false;
        const complete = () => {
          if (returned) return;
          returned = true;
          if (reply.ok) resolve(reply.value);
          else reject(new Error(reply.error));
        };
        const stopTimer = setTimeout(complete, stopTimeoutMs);
        void Promise.resolve().then(() => worker.terminate()).then(() => {
          if (stopping === worker) stopping = null;
          clearTimeout(stopTimer);
          complete();
        }, () => {
          if (exited && stopping === worker) stopping = null;
          clearTimeout(stopTimer);
          complete();
        });
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'Session discovery timed out.' }), timeoutMs);
      worker.on('message', finish);
      worker.on('error', (error: Error) => finish({ ok: false, error: error.message }));
      worker.on('exit', () => {
        exited = true;
        if (stopping === worker) stopping = null;
        finish({ ok: false, error: 'Session discovery worker exited before returning a result.' });
      });
    }));
    pending.set(key, task);
    tail = task.catch(() => {});
    void task.finally(() => { if (pending.get(key) === task) pending.delete(key); }).catch(() => {});
    return task;
  }

  return {
    skills: (cwd: string) => run({ kind: 'skills', cwd }) as Promise<SkillEntry[]>,
    claudeContext: (cwd: string, modelLabel: string | null) => run({ kind: 'claude-context', cwd, modelLabel }) as Promise<SessionContext>,
    agyContext: (cwd: string, home: string, plugins: AgyPluginInfo[]) => run({ kind: 'agy-context', cwd, home, plugins }) as Promise<AgyDisk>,
  };
}

export const sessionDiscovery = createSessionDiscovery();
