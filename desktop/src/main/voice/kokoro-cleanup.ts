// One-time tidy-up after Kokoro was dropped (owner, 2026-12-21: "i think we should just drop kokoro tbh").
// Computers that downloaded the old Kokoro voice still hold ~104 MB of it at `<userData>/voice/tts-model/kokoro-*` (plus a `.complete` marker beside it).
// Nothing reads it any more, so it is deleted ONCE the window is up. It touches only that exact pattern inside the app's own voice folder: never the shared speech
// runtime (voice/runtime), voice typing's model (voice/model), or the YouCoded basic voice (voice/basic-voice).
import { promises as fsp } from 'fs';
import * as path from 'path';
import { voiceRoot } from './voice-pin';

/** The folders removed, as paths (for the log line and the tests). Never throws: a failure is logged and ignored (the files are only wasted space). */
export async function removeLeftoverKokoro(userData: string, log: (msg: string) => void = () => {}): Promise<string[]> {
  const removed: string[] = [];
  const root = path.join(voiceRoot(userData), 'tts-model');
  try {
    // WHY async fs: a 150 MB tree takes a moment to delete and the main process never blocks (performance rule 1).
    const names = await fsp.readdir(root).catch(() => [] as string[]);
    for (const n of names) {
      if (!/^kokoro-/.test(n)) continue; // anything else in there is not ours to delete
      const p = path.join(root, n);
      await fsp.rm(p, { recursive: true, force: true });
      removed.push(p);
    }
    if (removed.length) {
      // The downloader's marker and an empty folder are all that is left; remove the folder only when nothing but them remains.
      const left = (await fsp.readdir(root).catch(() => [] as string[])).filter((n) => n !== '.complete');
      if (left.length === 0) { await fsp.rm(root, { recursive: true, force: true }); removed.push(root); }
    }
    // A half-finished Kokoro download or unpack (`tts-model.download` / `.unpacking`) is Kokoro's too: nothing else ever used those names.
    for (const sib of [`${root}.download`, `${root}.unpacking`]) {
      if (await fsp.stat(sib).then(() => true, () => false)) { await fsp.rm(sib, { recursive: true, force: true }); removed.push(sib); }
    }
    if (removed.length) log(`[read-aloud] removed leftover Kokoro voice files: ${removed.join(', ')}`);
  } catch (e) {
    log(`[read-aloud] could not remove leftover Kokoro voice files (ignored): ${e instanceof Error ? e.message : String(e)}`);
  }
  return removed;
}
