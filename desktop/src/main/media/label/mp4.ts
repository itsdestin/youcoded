// MP4 label: an XMP 'uuid' box appended at the top level. Videos are large, so
// this NEVER reads the file: it walks top-level box headers with 16-byte reads,
// then appends the box at the end of the file.
import * as fs from 'fs/promises';
import { LabelError } from './xmp';

export const XMP_UUID = Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex');

/** Reads every top-level box header; throws LabelError if they do not tile the file exactly. */
export async function walkMp4(fh: fs.FileHandle, fileSize: number): Promise<Array<{ pos: number; size: number; type: string }>> {
  const boxes: Array<{ pos: number; size: number; type: string }> = [];
  const head = Buffer.alloc(16);
  let pos = 0;
  while (pos < fileSize) {
    const { bytesRead } = await fh.read(head, 0, 16, pos);
    if (bytesRead < 8) throw new LabelError('MP4 box header is cut off');
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (boxes.length === 0 && type !== 'ftyp') throw new LabelError('not an MP4 file');
    if (size === 1) {
      if (bytesRead < 16) throw new LabelError('MP4 box header is cut off');
      const big = head.readBigUInt64BE(8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new LabelError('MP4 box too large');
      size = Number(big);
    } else if (size === 0) {
      // WHY refuse: "runs to end of file" would swallow a box appended after it.
      throw new LabelError('MP4 has a box that extends to the end of the file');
    }
    if (size < 8 || pos + size > fileSize) throw new LabelError('MP4 box sizes do not match the file');
    boxes.push({ pos, size, type });
    pos += size;
  }
  if (boxes.length === 0) throw new LabelError('not an MP4 file');
  return boxes;
}

export async function appendMp4Label(filePath: string, xmp: Buffer): Promise<void> {
  const fh = await fs.open(filePath, 'r+');
  try {
    const { size: original } = await fh.stat();
    await walkMp4(fh, original);
    const box = Buffer.alloc(24);
    box.writeUInt32BE(24 + xmp.length, 0);
    box.write('uuid', 4, 'latin1');
    XMP_UUID.copy(box, 8);
    try {
      await fh.write(Buffer.concat([box, xmp]), 0, 24 + xmp.length, original);
    } catch (e) {
      // WHY: a half-written box would corrupt the video; cut back to the original length.
      await fh.truncate(original).catch(() => {});
      throw e;
    }
  } finally {
    await fh.close();
  }
}
