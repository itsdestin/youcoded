// What an Antigravity chat sends along with the words: pictures as pictures, every other file as a link to it.
// The words themselves are untouched (they already name each file's path), so the bubble and the saved chat stay as they were.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMAGE_LIMITS_DEFAULT } from '../harness/capability-profile';
import type { ImagePreparerLike } from '../harness/image-prepare';
import { deliverableImageMediaType, imageDimensions, MAX_ATTACHMENT_BYTES, withinImageLimits } from '../harness/image-support';
import type { NativeSendResult } from '../../shared/types';
import type { AcpContentBlock } from './acp-types';

type Refused = { ok: false; reason: Extract<NativeSendResult, { status: 'failed' }>['reason'] & `picture-${string}`; file: string };

/** The blocks for `files`, in order, or the first picture that cannot go. */
export async function promptBlocks(files: string[], preparer: Pick<ImagePreparerLike, 'prepare'> | undefined): Promise<{ ok: true; blocks: AcpContentBlock[] } | Refused> {
  const blocks = await Promise.all(files.map((file) => blockFor(file, preparer)));
  const refused = blocks.find((b): b is Refused => 'ok' in b && b.ok === false);
  return refused ?? { ok: true, blocks: blocks as AcpContentBlock[] };
}

async function blockFor(file: string, preparer: Pick<ImagePreparerLike, 'prepare'> | undefined): Promise<AcpContentBlock | Refused> {
  const name = path.basename(file);
  const type = deliverableImageMediaType(file);
  if (!type) return { type: 'resource_link', uri: pathToFileURL(file).href, name };
  const tooLarge: Refused = { ok: false, reason: 'picture-too-large', file: name };
  const unreadable: Refused = { ok: false, reason: 'picture-unreadable', file: name };
  // WHY the default limits: they are what a native chat on a Google model uses, so a picture is shrunk the same in both.
  // WHY a failed preparer is ignored: the checks below still judge the original file.
  const prepared = await preparer?.prepare(file, IMAGE_LIMITS_DEFAULT).catch(() => undefined);
  // WHY the size decides the reason: the preparer only knows a picture's size once it could read it.
  if (prepared?.kind === 'refused') return prepared.width === undefined ? unreadable : tooLarge;
  const source = prepared?.kind === 'prepared' ? { path: prepared.path, type: prepared.mediaType as string } : { path: file, type };
  try {
    // WHY the size first: a huge file must never be read into memory just to be turned away.
    if ((await fs.promises.stat(source.path)).size > MAX_ATTACHMENT_BYTES) return tooLarge;
    const data = await fs.promises.readFile(source.path);
    const size = imageDimensions(data);
    // WHY unreadable, where a native chat sends it anyway: a file that is not really a picture would fail on Google's side, after sending.
    if (!size) return unreadable;
    if (!withinImageLimits(size, IMAGE_LIMITS_DEFAULT)) return tooLarge;
    return { type: 'image', mimeType: source.type, data: data.toString('base64') };
  } catch { return unreadable; }
}
