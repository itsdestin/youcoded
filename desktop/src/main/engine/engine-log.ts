// llama-server's output kept at ~/.youcoded/engine/engine.log (per machine; rotates to .1 past
// MAX_BYTES). Must never affect the engine: writes are async and failures swallowed.

import * as fs from 'fs';

const MAX_BYTES = 4 * 1024 * 1024;

export interface EngineLog {
  /** Mark the start of a spawn, so one file's runs can be told apart. */
  begin(args: readonly string[]): void;
  write(chunk: Buffer | string): void;
  /** Resolves once nothing more can land on disk, so stop() does not return before the last
   *  async write. Safe to call twice; a later write() reopens. */
  close(): Promise<void>;
}

export function openEngineLog(filePath: string, maxBytes = MAX_BYTES): EngineLog {
  let stream: fs.WriteStream | null = null;
  let size = 0;
  let rotating = false;
  let failed = false;
  let rotation: Promise<void> = Promise.resolve();

  // Opened on first write: models.ini was just written there, so no blocking mkdir.
  const open = () => {
    stream = fs.createWriteStream(filePath, { flags: 'a' });
    stream.on('error', () => { stream = null; failed = true; }); // no log beats a crash
  };

  const rotate = () => {
    if (rotating || !stream) return;
    rotating = true;
    const old = stream;
    stream = null;
    // Kept as a promise so close() can wait for the rename too.
    rotation = new Promise<void>((resolve) => {
      old.end(() => {
        fs.promises.rename(filePath, `${filePath}.1`).catch(() => { /* keep appending to the same file */ })
          .finally(() => { size = 0; rotating = false; resolve(); });
      });
    });
  };

  const write = (chunk: Buffer | string) => {
    if (rotating || failed) return;
    if (!stream) open();
    const n = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
    stream!.write(chunk);
    size += n;
    if (size > maxBytes) rotate();
  };

  // Size the existing file once, at open, so a long-lived file still rotates.
  fs.promises.stat(filePath).then((st) => { size += st.size; }, () => { /* new file */ });

  return {
    begin: (args) => write(`\n===== ${new Date().toISOString()} engine start: ${args.join(' ')}\n`),
    write,
    close: async () => {
      const s = stream;
      stream = null;
      if (s && !s.destroyed) {
        // 'close' fires after the (possibly still pending) open and every queued
        // write have finished — or after an error destroyed the stream.
        await new Promise<void>((resolve) => { s.once('close', () => resolve()); s.end(); });
      }
      await rotation;
    },
  };
}
