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
      // WHY: a 64-bit box is at least its own 16-byte header; smaller is corrupt.
      if (size < 16) throw new LabelError('MP4 box size is smaller than its header');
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

const hasXmpBox = async (fh: fs.FileHandle, boxes: Array<{ pos: number; size: number; type: string }>): Promise<boolean> => {
  const u = Buffer.alloc(24);
  for (const b of boxes) {
    if (b.type !== 'uuid' || b.size < 24) continue;
    await fh.read(u, 0, 24, b.pos);
    if (u.subarray(8, 24).equals(XMP_UUID)) return true;
  }
  return false;
};

/** Appends the label box. Returns false (file untouched) when an XMP box is already there. `open` is injectable for tests. */
export async function appendMp4Label(
  filePath: string,
  xmp: Buffer,
  open: (p: string) => Promise<fs.FileHandle> = (p) => fs.open(p, 'r+'),
): Promise<boolean> {
  const fh = await open(filePath);
  try {
    const { size: original } = await fh.stat();
    const boxes = await walkMp4(fh, original);
    if (await hasXmpBox(fh, boxes)) return false;
    const head = Buffer.alloc(24);
    head.writeUInt32BE(24 + xmp.length, 0);
    head.write('uuid', 4, 'latin1');
    XMP_UUID.copy(head, 8);
    const all = Buffer.concat([head, xmp]);
    try {
      // WHY loop: fh.write may report fewer bytes than asked (full disk) without throwing.
      let done = 0;
      while (done < all.length) {
        const { bytesWritten } = await fh.write(all, done, all.length - done, original + done);
        if (bytesWritten <= 0) throw new Error('disk write made no progress');
        done += bytesWritten;
      }
    } catch (e) {
      // WHY: a half-written box would corrupt the video; cut back to the original length.
      await fh.truncate(original).catch(() => {}); // benign: restoring the original length is best effort after a failed label write
      throw e;
    }
    return true;
  } finally {
    await fh.close();
  }
}
