// The helper process: starts programs for the app (see exec-core.ts for why). Started by proc-runner.ts with the app's own executable running as plain
// Node (ELECTRON_RUN_AS_NODE), with a message channel to the app. Loads nothing of the app: only Node's modules and exec-core.
//
// Messages in:  { t: 'run', id, spec } | { t: 'cancel', id }
// Messages out: { t: 'ready' } once at start | { t: 'done', id, outcome }
import { startRun, type RunOutcome, type RunSpec, type Running } from './exec-core';

type In = { t: 'run'; id: number; spec: RunSpec } | { t: 'cancel'; id: number };

const running = new Map<number, Running>();
const send = (m: unknown): void => { try { process.send?.(m); } catch { /* benign: the app is gone; the disconnect handler below ends this process */ } };

process.on('message', (raw: In) => {
  if (raw.t === 'cancel') { running.get(raw.id)?.cancel(); return; }
  if (raw.t !== 'run') return;
  const { id, spec } = raw;
  const r = startRun(spec);
  running.set(id, r);
  void r.done.then((outcome: RunOutcome) => { running.delete(id); send({ t: 'done', id, outcome }); });
});

// WHY: when the app goes away (closed, crashed, killed) nothing is left running for it. A git call that outlived the app would hold a lock file in the
// person's folder with nobody to wait for it.
process.on('disconnect', () => {
  for (const r of running.values()) r.cancel();
  setTimeout(() => process.exit(0), 200).unref();
});

send({ t: 'ready' });
