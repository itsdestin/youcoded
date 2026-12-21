// One-time tidy-up after Kokoro was dropped (owner, 2026-12-21: "i think we should just drop kokoro tbh").
// Computers that downloaded the old Kokoro voice still hold ~104 MB of it at `<userData>/voice/tts-model/kokoro-*` (plus a `.complete` marker beside it).
// Nothing reads it any more, so it is deleted ONCE the window is up. It touches only that exact pattern inside the app's own voice folder: never the shared speech
// runtime (voice/runtime), voice typing's model (voice/model), or the YouCoded basic voice (voice/basic-voice, except an old eSpeak `package` folder inside it).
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
    // WHY not only when something was removed just now (review 3 F4): an earlier run may have deleted the kokoro-* folders and left the folder with only its `.complete` marker.
    // The downloader's marker and an empty folder are all that is left then; remove the folder only when nothing but them remains.
    if (names.length) {
      const left = (await fsp.readdir(root).catch(() => [] as string[])).filter((n) => n !== '.complete');
      if (left.length === 0) { await fsp.rm(root, { recursive: true, force: true }); removed.push(root); }
    }
    // WHY the old eSpeak basic voice too (review 3 F4): it lived at voice/basic-voice/package (espeak-ng.js + espeak-ng.data) and is read by nothing now. Identified ONLY by the file
    // the file espeak-ng.js inside that folder, which the Kitten layout (`basic-voice/kitten-nano-*`) never had, so the voice that is installed now is never touched.
    const basic = path.join(voiceRoot(userData), 'basic-voice');
    const espeakDir = path.join(basic, 'package');
    if (await fsp.stat(path.join(espeakDir, 'espeak-ng.js')).then(() => true, () => false)) {
      await fsp.rm(espeakDir, { recursive: true, force: true }); removed.push(espeakDir);
      const left = (await fsp.readdir(basic).catch(() => [] as string[])).filter((n) => n !== '.complete');
      if (left.length === 0) { await fsp.rm(basic, { recursive: true, force: true }); removed.push(basic); }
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
