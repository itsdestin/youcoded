// chat-shell.ts — the ONE way content that came from a chat opens or reveals a file on this computer.
//
// WHY (Destin, watching deck W-13): a path shown in a chat another device runs names a file on THAT device; opening the same path here
// would open a different file that happens to share it. Main refuses open/reveal only when the request's ORIGIN chat is a watched one,
// so every chat-content call site must say which chat it came from. These helpers REQUIRE a session id, and
// tests/chat-shell-origin.test.ts fails if a chat-content component calls the raw bridge (shell.openPath / showItemInFolder) itself.
// Settings, projects, downloads and logs have no chat origin and keep calling the bridge directly: they are never refused.
import { createContext, useContext } from 'react';
import { getWatchState } from '../state/watch-state';
import { announce } from './announce';

const bridge = () => (window as { claude?: { shell?: any } }).claude?.shell;

/** Which chat the artifact viewers below are showing a file for (provided by ActiveArtifactView from its sessionId). */
export const ChatOriginContext = createContext<string | null>(null);

/** Open a file a chat produced in the computer's own app. Resolves '' on success, else the reason (main's wording). */
// A watched chat's synced copy on this device. WHY: main refuses a watched chat's paths (they name the other device's files); a file inside the copy
// is this device's own, so it is opened without naming the chat.
const copies = new Map<string, string>();
export function setChatCopyFolder(sessionId: string, folder: string | null): void { if (folder) copies.set(sessionId, folder.replace(/\\/g, '/')); else copies.delete(sessionId); }
/** The watched chat's folder in this device's copy, once something has asked for it. */
export const chatCopyFolder = (sessionId: string): string | undefined => copies.get(sessionId);
/**
 * A file a watched chat names, in this device's copy: asked of main at the click, which knows both devices' folders.
 * The path here; 'missing' when the copy does not hold it (already said to the person); null when there is no copy of this project here.
 */
export async function watchedCopyPath(sessionId: string, filePath: string): Promise<string | 'missing' | null> {
  const chatId = getWatchState(sessionId)?.chatId;
  const ask = (window as { claude?: { mesh?: { watchedFiles?: (r: { chatId: string; paths: string[] }) => Promise<any> } } }).claude?.mesh?.watchedFiles;
  const r = chatId && ask ? await ask({ chatId, paths: [filePath] }).catch(() => null /* benign: treated as no copy */) : null;
  if (!r?.ok) return null;
  if (r.folder) setChatCopyFolder(sessionId, r.folder);
  const file = r.files[0];
  if (file && !file.missing) return file.here;
  announce("That file isn't on this device.", { durationMs: 5000 });
  return 'missing';
}
const originOf = (sessionId: string, filePath: string): string | undefined => {
  const copy = copies.get(sessionId); const p = filePath.replace(/\\/g, '/');
  return copy && p.startsWith(`${copy}/`) && !p.split('/').includes('..') ? undefined : sessionId;
};

export function openPathFromChat(sessionId: string, filePath: string): Promise<string> {
  return Promise.resolve(bridge()?.openPath?.(filePath, originOf(sessionId, filePath))).then((r) => (typeof r === 'string' ? r : ''));
}

/** Show a file a chat produced in the computer's file manager. */
export function revealFromChat(sessionId: string, filePath: string): void {
  void bridge()?.showItemInFolder?.(filePath, originOf(sessionId, filePath));
}

/** The chat a right-clicked element belongs to (the chat view tags its content), or undefined when it is not inside one. */
const chatOriginOf = (el: Element): string | undefined => el.closest('[data-chat-session-id]')?.getAttribute('data-chat-session-id') || undefined;

/** For a menu built from a clicked element: the origin is read from the element, so a menu cannot forget it. An element outside any chat has no origin. */
export function openPathFromElement(el: Element, filePath: string): Promise<string> {
  const id = chatOriginOf(el);
  return id ? openPathFromChat(id, filePath) : Promise.resolve(bridge()?.openPath?.(filePath)).then((r) => (typeof r === 'string' ? r : ''));
}
export function revealFromElement(el: Element, filePath: string): void {
  const id = chatOriginOf(el);
  if (id) revealFromChat(id, filePath); else void bridge()?.showItemInFolder?.(filePath);
}

/** For the artifact viewers: opens/reveals with the origin of the ActiveArtifactView they sit in. */
export function useChatShell(): { open: (p: string) => Promise<string>; reveal: (p: string) => void } {
  const id = useContext(ChatOriginContext);
  return {
    open: (p) => (id ? openPathFromChat(id, p) : Promise.resolve(bridge()?.openPath?.(p)).then((r) => (typeof r === 'string' ? r : ''))),
    reveal: (p) => { if (id) revealFromChat(id, p); else void bridge()?.showItemInFolder?.(p); },
  };
}
