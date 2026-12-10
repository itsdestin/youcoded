// Shared pieces of the three big-file downloaders (models, engine, voice).
// Pure Node: NO `electron` import, because the phone runs this same backend
// through headless boot and tests/create-runtime.test.ts walks the import graph.
import type { Writable } from 'stream';

/** Opens the file a download is written to. The default is `fs.createWriteStream`;
 *  it is a seam so a test can hand back a stream that fails on its own (disk
 *  full) after a successful write, which a real file cannot do on demand.
 *  WHY: the crash guard on stream 'error' only matters for an error raised
 *  OUTSIDE a pending write callback, and no ordinary fake reaches that path. */
export type OpenWrite = (file: string, opts: { flags: string }) => Writable;
