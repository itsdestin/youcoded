// Deletes what the dropped Kokoro voice left in <userData>/voice (~104 MB).
// Touches only those exact names: never the runtime, voice typing's model or the
// current basic voice.
import { promises as fsp } from 'fs';
import * as path from 'path';
import { voiceRoot } from './voice-pin';

/** Returns the removed paths. Never throws. */
export async function removeLeftoverKokoro(userData: string, log: (msg: string) => void = () => {}): Promise<string[]> {
  const removed: string[] = [];
  const root = path.join(voiceRoot(userData), 'tts-model');
  try {
    const names = await fsp.readdir(root).catch(() => [] as string[]);
    for (const n of names) {
      if (!/^kokoro-/.test(n)) continue; // anything else is not ours
      const p = path.join(root, n);
      await fsp.rm(p, { recursive: true, force: true });
      removed.push(p);
    }
    // Also covers an earlier run that left only the `.complete` marker.
    if (names.length) {
      const left = (await fsp.readdir(root).catch(() => [] as string[])).filter((n) => n !== '.complete');
      if (left.length === 0) { await fsp.rm(root, { recursive: true, force: true }); removed.push(root); }
    }
    // The old eSpeak basic voice (basic-voice/package), identified only by
    // espeak-ng.js, which the Kitten layout never had.
    const basic = path.join(voiceRoot(userData), 'basic-voice');
    const espeakDir = path.join(basic, 'package');
    if (await fsp.stat(path.join(espeakDir, 'espeak-ng.js')).then(() => true, () => false)) {
      await fsp.rm(espeakDir, { recursive: true, force: true }); removed.push(espeakDir);
      const left = (await fsp.readdir(basic).catch(() => [] as string[])).filter((n) => n !== '.complete');
      if (left.length === 0) { await fsp.rm(basic, { recursive: true, force: true }); removed.push(basic); }
    }
    // Kokoro's half-finished download/unpack.
    for (const sib of [`${root}.download`, `${root}.unpacking`]) {
      if (await fsp.stat(sib).then(() => true, () => false)) { await fsp.rm(sib, { recursive: true, force: true }); removed.push(sib); }
    }
    if (removed.length) log(`[read-aloud] removed leftover Kokoro voice files: ${removed.join(', ')}`);
  } catch (e) {
    log(`[read-aloud] could not remove leftover Kokoro voice files (ignored): ${e instanceof Error ? e.message : String(e)}`);
  }
  return removed;
}
