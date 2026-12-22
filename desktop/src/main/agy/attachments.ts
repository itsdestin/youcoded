// Pictures go as pictures, other files as links; the words are untouched.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_LIMITS_DEFAULT } from '../harness/capability-profile';
import type { ImagePreparerLike } from '../harness/image-prepare';
import { deliverableImageMediaType, downscaledNote, imageDimensions, MAX_ATTACHMENT_BYTES, MAX_IMAGE_BYTES_PER_TURN, withinImageLimits } from '../harness/image-support';
import { sniffPictureType } from '../picture-actions';
import type { NativeSendResult } from '../../shared/types';
import type { AcpContentBlock } from './acp-types';

type Refused = { ok: false; reason: Extract<NativeSendResult, { file: string }>['reason']; file: string };
/** A picture that may go. `original` set when it was shrunk. */
interface Ready { path: string; name: string; bytes: number; original?: { path: string; width: number; height: number } }

/** The blocks for `files`, in order, then any notes about shrunk pictures; or why the message cannot go. */
export async function promptBlocks(files: string[], preparer: Pick<ImagePreparerLike, 'prepare'> | undefined): Promise<{ ok: true; blocks: AcpContentBlock[] } | Refused> {
  const checked = await Promise.all(files.map((file) => check(file, preparer)));
  const refused = checked.find((c): c is Refused => 'ok' in c);
  if (refused) return refused;
  // Total checked before reading: every picture is held in memory and sent as one line. Same limit as a native chat's turn.
  const total = checked.reduce((sum, c) => sum + ('bytes' in c ? c.bytes : 0), 0);
  if (total > MAX_IMAGE_BYTES_PER_TURN) return { ok: false, reason: 'pictures-too-large', file: '' };
  const blocks: AcpContentBlock[] = [];
  const notes: AcpContentBlock[] = [];
  for (const item of checked) {
    if ('ok' in item) return item;
    if ('link' in item) { blocks.push(item.link); continue; }
    const picture = await load(item);
    if ('ok' in picture) return picture;
    blocks.push(picture.block);
    if (picture.note) notes.push({ type: 'text', text: picture.note });
  }
  return { ok: true, blocks: [...blocks, ...notes] };
}

async function check(file: string, preparer: Pick<ImagePreparerLike, 'prepare'> | undefined): Promise<{ link: AcpContentBlock } | Ready | Refused> {
  const name = path.basename(file);
  if (!deliverableImageMediaType(file)) return { link: { type: 'resource_link', uri: pathToFileURL(file).href, name } };
  const tooLarge: Refused = { ok: false, reason: 'picture-too-large', file: name };
  const unreadable: Refused = { ok: false, reason: 'picture-unreadable', file: name };
  try {
    // Before anything opens it: a pipe or device named like a picture never ends and would block this chat's sends.
    if (!(await fs.promises.stat(file)).isFile()) return unreadable;
    // Default limits = a native Google chat's. benign: a failed preparer is ignored; the checks below judge the original.
    const prepared = await preparer?.prepare(file, IMAGE_LIMITS_DEFAULT).catch(() => undefined);
    // No width = the preparer could not read it.
    if (prepared?.kind === 'refused') return prepared.width === undefined ? unreadable : tooLarge;
    const shrunk = prepared?.kind === 'prepared' ? prepared : undefined;
    const source = shrunk?.path ?? file;
    const bytes = (await fs.promises.stat(source)).size;
    // Before the read, so a huge file never enters memory.
    if (bytes > MAX_ATTACHMENT_BYTES) return tooLarge;
    return { path: source, name, bytes, ...(shrunk ? { original: { path: file, width: shrunk.width, height: shrunk.height } } : {}) };
  } catch { return unreadable; }
}

async function load(picture: Ready): Promise<{ block: AcpContentBlock; note: string | null } | Refused> {
  const unreadable: Refused = { ok: false, reason: 'picture-unreadable', file: picture.name };
  try {
    const data = await fs.promises.readFile(picture.path);
    // Sniffed: downloads are often mislabelled and some models reject a wrong label.
    const type = sniffPictureType(data)?.type;
    const size = imageDimensions(data);
    // A native chat sends it anyway; here it would fail on Google's side after sending.
    if (!type || !size) return unreadable;
    if (!withinImageLimits(size, IMAGE_LIMITS_DEFAULT)) return { ...unreadable, reason: 'picture-too-large' };
    // Untold, the assistant takes a blurred screenshot as the real thing.
    return { block: { type: 'image', mimeType: type, data: data.toString('base64') }, note: picture.original ? downscaledNote(picture.original, size) : null };
  } catch { return unreadable; }
}
