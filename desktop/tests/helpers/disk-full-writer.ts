// A download target that fails by itself, after a successful first write, for the
// big-file downloaders. An error outside a write callback has no listener unless
// the stream's 'error' is guarded; a fake that only fails inside the callback
// cannot test that guard.
import * as fs from 'fs';
import { Writable } from 'stream';
import type { OpenWrite } from '../../src/main/download-stream';

export const ENOSPC_TEXT = 'ENOSPC: no space left on device, write';

function enospc(): Error {
  return Object.assign(new Error(ENOSPC_TEXT), { code: 'ENOSPC' });
}

/** `mid-stream`: first chunk lands, then the stream errors by itself while the
 *  downloader is waiting for the next chunk. `on-finish`: every write succeeds
 *  and the error only surfaces when the file is flushed at the end. */
export type DiskFullMode = 'mid-stream' | 'on-finish';

export function diskFullRig(mode: DiskFullMode) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const chunk = () => new Uint8Array(8).fill(7);

  const openWrite: OpenWrite = (file, opts) => {
    const real = fs.createWriteStream(file, { flags: opts.flags });
    let writes = 0;
    const w = new Writable({
      write(data, _enc, cb) {
        real.write(data, (err) => {
          cb(err);
          if (!err && mode === 'mid-stream' && ++writes === 1) {
            // Outside any write callback: nothing is waiting on this stream.
            setImmediate(() => { w.emit('error', enospc()); setImmediate(release); });
          }
        });
      },
      final(cb) { real.end(() => cb(mode === 'on-finish' ? enospc() : undefined)); },
      destroy(err, cb) { real.destroy(); cb(err); },
    });
    return w;
  };

  /** A response body that holds back its second chunk until the writer has
   *  failed, so the failure always lands while the downloader is mid-read. */
  const response = (status = 200) => {
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        n += 1;
        if (n === 2 && mode === 'mid-stream') await released;
        if (n > 3) { c.close(); return; }
        c.enqueue(chunk());
      },
    });
    return new Response(body, { status, headers: { 'content-length': '24' } });
  };

  return { openWrite, response };
}
