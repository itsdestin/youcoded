// Single entry for the "AI-made" label. Fails soft: any problem returns
// {labelled:false, reason} and the file on disk is exactly as it was.
import * as fs from 'fs/promises';
import * as path from 'path';
import { buildXmp, LabelError, type LabelInfo } from './xmp';
import { embedPng, embedJpeg, embedWebp, embedMp3, embedWav } from './embed';
import { appendMp4Label } from './mp4';

export { pcmToWav } from './embed';
export { DIGITAL_SOURCE_TYPE, type LabelInfo } from './xmp';

export type LabelKind = 'png' | 'jpeg' | 'webp' | 'mp3' | 'wav' | 'mp4';
export type LabelResult = { labelled: true } | { labelled: false; reason: string };

const ALREADY = Buffer.from('xmp:CreatorTool="YouCoded"', 'latin1');
const EMBED = { png: embedPng, jpeg: embedJpeg, webp: embedWebp, mp3: embedMp3, wav: embedWav } as const;

export async function writeLabel(filePath: string, kind: LabelKind, info: LabelInfo): Promise<LabelResult> {
  let tmpPath: string | null = null;
  try {
    const xmp = buildXmp(info);
    if (kind === 'mp4') {
      await appendMp4Label(filePath, xmp); // streams; restores the length itself on failure
      return { labelled: true };
    }
    const embed = EMBED[kind];
    if (!embed) return { labelled: false, reason: `unsupported kind ${String(kind)}` };
    const original = await fs.readFile(filePath);
    // WHY unchanged: a second label would only duplicate the first; the packet is plain ASCII in every container.
    if (original.includes(ALREADY)) return { labelled: true };
    const labelled = embed(original, xmp);
    // WHY temp + rename: the rename is atomic, so a crash or full disk can never leave a half-written image.
    tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.label-${process.pid}-${Date.now()}.tmp`);
    await fs.writeFile(tmpPath, labelled, { flag: 'wx' });
    await fs.rename(tmpPath, filePath);
    tmpPath = null;
    return { labelled: true };
  } catch (e) {
    if (tmpPath) await fs.unlink(tmpPath).catch(() => {}); // benign: deleting a temp file; a leftover is harmless
    return { labelled: false, reason: e instanceof LabelError ? e.message : `could not write the label: ${(e as Error).message}` };
  }
}
