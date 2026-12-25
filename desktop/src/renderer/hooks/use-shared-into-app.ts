import { useEffect, useRef, useState } from 'react';
import { SHARE_NUDGE } from '../android-local-bridge';
import { announce, announceFailed } from '../utils/announce';

export interface SharedFile { path: string; name: string; url: string }
export interface SharedIn { text: string; files: SharedFile[]; refused?: string[] }

interface Phone {
  takeShared?: () => Promise<SharedIn | null>;
  sharedPaths?: (files: SharedFile[]) => Promise<string[]>;
}
const phone = (): Phone | undefined => (window.claude as unknown as { android?: Phone } | undefined)?.android;

function sharedLine(item: SharedIn): string {
  const what = item.files.length > 1 ? `${item.files.length} shared files`
    : item.files.length === 1 ? item.files[0].name : 'the shared text';
  return `Start a chat to add ${what}.`;
}

/**
 * Puts what another app shared (Android's Share menu) in a message box. It is never sent.
 * The phone holds it until this asks, so nothing is lost while the app starts or reconnects; with no chat to put it
 * in, this holds it and returns the line the new-chat screen shows.
 */
export function useSharedIntoApp(opts: {
  /** The chats are loaded and the connection is up. */
  ready: boolean;
  /** The chat whose message box can take it, or null. */
  target: string | null;
  deliver: (sessionId: string, text: string, paths: string[]) => void;
  /** Once per held item: show the new-chat screen, or say `line` if another chat stays up. */
  onNoChat: (line: string) => void;
}): string | null {
  const { ready, target } = opts;
  const [held, setHeld] = useState<SharedIn | null>(null);
  const latest = useRef(opts);
  latest.current = opts;
  const offered = useRef<SharedIn | null>(null);

  useEffect(() => {
    if (!ready) return;
    const pull = () => {
      phone()?.takeShared?.()?.then((got) => {
        if (!got?.files) return; // nothing shared (the workbench's stand-in answers an empty list)
        // WHY one notice: each new one replaces the last, so only the final file left out would be named.
        if (got.refused?.length) announce(got.refused.join(' '), { durationMs: 8000, tone: 'error' });
        if (!got.text && !got.files.length) return;
        setHeld((prev) => prev
          ? { text: [prev.text, got.text].filter(Boolean).join('\n\n'), files: [...prev.files, ...got.files] }
          : got);
      }, (err) => announceFailed('add what you shared', err));
    };
    pull();
    window.addEventListener(SHARE_NUDGE, pull);
    return () => window.removeEventListener(SHARE_NUDGE, pull);
  }, [ready]);

  useEffect(() => {
    if (!held || !ready) return;
    if (!target) {
      if (offered.current !== held) { offered.current = held; latest.current.onNoChat(sharedLine(held)); }
      return;
    }
    setHeld(null);
    const item = held;
    void (async () => {
      try {
        const paths = item.files.length ? await phone()?.sharedPaths?.(item.files) ?? [] : [];
        if (item.text || paths.length) latest.current.deliver(target, item.text, paths);
      } catch (err) {
        announceFailed('add what you shared', err);
      }
    })();
  }, [held, ready, target]);

  return held && !target ? sharedLine(held) : null;
}
