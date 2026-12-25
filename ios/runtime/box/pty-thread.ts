// Runs pty-worker.js on a thread, one per session: iPhone apps cannot start programs, and the worker
// only needs process.send/on. node-pty is swapped at build.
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
