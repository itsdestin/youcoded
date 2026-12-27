// The helper process: starts programs for the app (see exec-core.ts for why). Started by proc-runner.ts with the app's own executable running as plain
// Node (ELECTRON_RUN_AS_NODE), with a message channel to the app. Loads nothing of the app: only Node's modules and exec-core.
//
// Messages in:  { t: 'run', id, spec } | { t: 'cancel', id }
// Messages out: { t: 'ready' } once at start | { t: 'done', id, outcome }
import { startRun, type RunOutcome, type RunSpec, type Running } from './exec-core';

type In = { t: 'run'; id: number; spec: RunSpec } | { t: 'cancel'; id: number };

const running = new Map<number, Running>();
const send = (m: unknown): void => { try { process.send?.(m); } catch { /* benign: the app is gone; the disconnect handler below ends this process */ } };

let closing = false;
const exitWhenIdle = (): void => { if (closing && running.size === 0) process.exit(0); };

process.on('message', (raw: In) => {
  if (closing) return;   // the app is gone: no new work (nobody could receive its answer)
  if (raw.t === 'cancel') { running.get(raw.id)?.cancel(); return; }
  if (raw.t !== 'run') return;
  const { id, spec } = raw;
  const r = startRun(spec);
  running.set(id, r);
  void r.done.then((outcome: RunOutcome) => { running.delete(id); send({ t: 'done', id, outcome }); exitWhenIdle(); });
});

// WHY it lets running programs finish and does NOT stop them (as the app always behaved: git was a child of the app and kept going when the app closed): a commit or push cut off in the middle can leave a
// lock file or a half-written state in the person's folder. It takes no new work, ends as soon as the last program is done, and gives up waiting after this long, leaving any program still running to finish alone.
const GRACE_MS = 30_000;
process.on('disconnect', () => {
  closing = true;
  exitWhenIdle();
  setTimeout(() => process.exit(0), GRACE_MS).unref();
});

send({ t: 'ready' });
