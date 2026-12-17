// What an Antigravity chat sends along with the words: pictures as pictures, every other file as a link to it.
// The words themselves are untouched (they already name each file's path), so the bubble and the saved chat stay as they were.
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
/** A picture that may go: where its bytes are, how many, and (when it was shrunk) what it was before. */
interface Ready { path: string; name: string; bytes: number; original?: { path: string; width: number; height: number } }

/** The blocks for `files`, in order, then any notes about shrunk pictures; or why the message cannot go. */
export async function promptBlocks(files: string[], preparer: Pick<ImagePreparerLike, 'prepare'> | undefined): Promise<{ ok: true; blocks: AcpContentBlock[] } | Refused> {
  const checked = await Promise.all(files.map((file) => check(file, preparer)));
  const refused = checked.find((c): c is Refused => 'ok' in c);
  if (refused) return refused;
  // WHY a limit on the total, checked before anything is read: every picture is held in memory and the message goes out as one line.
  // The number is the one a native chat keeps for the pictures of one turn.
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
    // WHY first, before anything opens it: a pipe or a device named like a picture never ends, and would hold this chat's sends for good.
    if (!(await fs.promises.stat(file)).isFile()) return unreadable;
    // WHY the default limits: they are what a native chat on a Google model uses, so a picture is shrunk the same in both.
    // benign: a failed preparer is ignored, the checks below still judge the original file.
    const prepared = await preparer?.prepare(file, IMAGE_LIMITS_DEFAULT).catch(() => undefined);
    // WHY the size decides the reason: the preparer only knows a picture's size once it could read it.
    if (prepared?.kind === 'refused') return prepared.width === undefined ? unreadable : tooLarge;
    const shrunk = prepared?.kind === 'prepared' ? prepared : undefined;
    const source = shrunk?.path ?? file;
    const bytes = (await fs.promises.stat(source)).size;
    // WHY the size before the read: a huge file must never be read into memory just to be turned away.
    if (bytes > MAX_ATTACHMENT_BYTES) return tooLarge;
    return { path: source, name, bytes, ...(shrunk ? { original: { path: file, width: shrunk.width, height: shrunk.height } } : {}) };
  } catch { return unreadable; }
}

async function load(picture: Ready): Promise<{ block: AcpContentBlock; note: string | null } | Refused> {
  const unreadable: Refused = { ok: false, reason: 'picture-unreadable', file: picture.name };
  try {
    const data = await fs.promises.readFile(picture.path);
    // WHY from the bytes: a downloaded JPEG is often named .png, and some models turn down a picture whose label is wrong.
    const type = sniffPictureType(data)?.type;
    const size = imageDimensions(data);
    // WHY unreadable, where a native chat sends it anyway: a file that is not really a picture would fail on Google's side, after sending.
    if (!type || !size) return unreadable;
    if (!withinImageLimits(size, IMAGE_LIMITS_DEFAULT)) return { ...unreadable, reason: 'picture-too-large' };
    // WHY the note: untold, the assistant would read a blurred screenshot as the real thing.
    return { block: { type: 'image', mimeType: type, data: data.toString('base64') }, note: picture.original ? downscaledNote(picture.original, size) : null };
  } catch { return unreadable; }
}
