// pty-thread.ts — runs the backend's terminal worker (desktop/src/main/pty-worker.js) on a THREAD of the app.
// WHY: on desktop and Android that worker is its own program, which an iPhone app may not start. The worker only
// talks to its parent through `process.send` / `process.on('message')`, so giving a thread those two is enough to
// run it unchanged; its terminal library is swapped for the box at build time (node-pty-box.ts, bridge.ts).
// One thread per session, exactly as there is one worker program per session elsewhere.
import { parentPort } from 'worker_threads';
import { whenSpawned } from './node-pty-box';

const port = parentPort!;
const proc = process as unknown as { send: (m: any, cb?: (e: Error | null) => void) => boolean; connected: boolean; emit: (ev: string, ...a: unknown[]) => boolean };
proc.connected = true;
proc.send = (m, cb) => {
  // The worker says "spawned" with the process number straight away; the box learns the number a moment later.
  if (m && m.type === 'spawned') void whenSpawned.then((pid) => port.postMessage({ ...m, pid }));
  else port.postMessage(m);
  if (cb) setImmediate(() => cb(null));
  return true;
};
port.on('message', (m: any) => {
  // The parent "hanging up" (a worker program's IPC channel closing) is sent as a message, since a thread has none.
  if (m && m.__disconnect) { proc.connected = false; proc.emit('disconnect'); return; }
  proc.emit('message', m);
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('../../../desktop/src/main/pty-worker.js');
