// Files attached in a chat another device runs: each goes to THAT device first and the message names the path it got there
// (watching deck W-13: full parity). A chip says "sending", or keeps a failure with a retry, and Send waits for every chip.
import { useCallback, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { draftKeyOf } from '../../state/chat-draft';
import { getWatchState } from '../../state/watch-state';
import { originalFileName } from '../../../shared/upload-name';
import { readComposerDraft, writeComposerDraft } from '../composer-draft-recovery';

export interface ComposerAttachment {
  path: string;
  name: string;
  isImage: boolean;
  /** For a watched chat, `path` is the path ON THE DEVICE RUNNING IT once the upload is done; until then (`upload` set) it is this device's own file, in `local`. */
  local?: string;
  upload?: { state: 'uploading' } | { state: 'failed'; message: string };
}
export type HeldDraft = { text: string; attachments: ComposerAttachment[]; at: number };

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
const chipFor = (path: string): ComposerAttachment => ({ path, name: originalFileName(path), isImage: IMAGE_EXTS.some((e) => path.toLowerCase().endsWith(e)) });
export const chipsFor = (paths: string[]): ComposerAttachment[] => paths.map(chipFor);
/** The paths a draft may keep: a chip still uploading (or failed) is not a path anyone can send, so it is never saved or carried to another window. */
export const settledPaths = (list: readonly ComposerAttachment[]): string[] => list.filter((a) => !a.upload).map((a) => a.path);
/** A saved draft's files, with what only this box's memory knows about them: the local file behind an uploaded one, and chips still on their way. */
export const restoreChips = (paths: string[], held: readonly ComposerAttachment[] = []): ComposerAttachment[] =>
  [...paths.map((p) => held.find((a) => a.path === p) ?? chipFor(p)), ...held.filter((a) => a.upload)];

export function useWatchedFiles(o: {
  shownSession: RefObject<string>;
  shown: RefObject<ComposerAttachment[]>;
  drafts: MutableRefObject<Map<string, HeldDraft>>;
  setShown: Dispatch<SetStateAction<ComposerAttachment[]>>;
}) {
  const latest = useRef(o);
  latest.current = o;
  const isShown = (session: string) => draftKeyOf(latest.current.shownSession.current as string) === draftKeyOf(session);

  const upload = useCallback(async (local: string, session: string) => {
    let res: { ok: true; path: string } | { ok: false; message: string };
    try {
      const up = window.claude.mesh?.uploadAttachment;
      res = up ? await up({ sessionId: session, localPath: local }) : { ok: false, message: 'This app cannot send files to the other device.' };
    } catch { res = { ok: false, message: 'Your file was not sent. Try again.' }; } // the answer never came: the chip offers a retry
    const apply = (list: ComposerAttachment[]) => list.map((a): ComposerAttachment => (a.local !== local || !a.upload ? a : res.ok
      ? { path: res.path, local, name: a.name, isImage: a.isImage }
      : { ...a, upload: { state: 'failed', message: res.message } }));
    if (isShown(session)) { latest.current.setShown(apply); return; }
    const key = draftKeyOf(session);
    const held = latest.current.drafts.current.get(key);
    if (!held) return;
    held.attachments = apply(held.attachments);
    held.at = Date.now();
    writeComposerDraft(`composer:${key}`, { text: held.text, attachments: settledPaths(held.attachments) });
  }, []);

  const retry = useCallback((local: string) => {
    latest.current.setShown((prev) => prev.map((a) => (a.local === local ? { ...a, upload: { state: 'uploading' } } : a)));
    void upload(local, latest.current.shownSession.current as string);
  }, [upload]);

  /** False = this device runs the chat; attach the files as usual. */
  const add = useCallback((session: string, paths: string[]): boolean => {
    if (!getWatchState(session)) return false;
    const key = draftKeyOf(session);
    const shown = isShown(session);
    const stored = shown ? null : readComposerDraft(`composer:${key}`);
    const held = latest.current.drafts.current.get(key);
    const have = shown ? latest.current.shown.current as ComposerAttachment[] : stored ? restoreChips(stored.attachments ?? [], held?.attachments) : held?.attachments ?? [];
    const taken = new Set(have.flatMap((a) => [a.path, a.local ?? '']));
    const fresh = paths.filter((p) => !taken.has(p));
    const chips = fresh.map((p): ComposerAttachment => ({ ...chipFor(p), local: p, upload: { state: 'uploading' } }));
    if (shown) latest.current.setShown((prev) => [...prev, ...chips]);
    else latest.current.drafts.current.set(key, { text: stored?.text ?? held?.text ?? '', attachments: [...have, ...chips], at: Date.now() });
    for (const p of fresh) void upload(p, session);
    return true;
  }, [upload]);

  return { add, retry };
}
