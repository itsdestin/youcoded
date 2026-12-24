import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

interface ArtifactBytesState {
  bytes: Uint8Array | null;
  loading: boolean;
  error: string | null;
  /** The file's real size when the host refused with `too-large` — a phone
   *  shows it on the card that offers Download instead of a preview. */
  sizeBytes?: number;
}

/** The open file's change count: ActiveArtifactView raises it when the file changes, and
 *  every byte viewer under it re-reads. */
export const FileReloadContext = createContext(0);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The hook's answer plus `reload`, which re-runs the same read (the error state's Try again). */
export interface ArtifactBytesResult extends ArtifactBytesState {
  reload: () => void;
}

// Decode a base64 string to bytes in the renderer. atob is available in both
// Electron and the remote browser; it yields a binary string we copy byte-wise.
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Load a file's raw bytes through the artifacts:read-binary IPC. Binary viewers
// (xlsx/docx/pdf/image) use this instead of fetch('file://…'), which the renderer
// can't do from the http(dev)/app(prod)/asset(Android) origin. Works on desktop,
// remote (routed to the host over WS), and Android (Kotlin base64 read).
export function useArtifactBytes(absolutePath: string): ArtifactBytesResult {
  const [state, setState] = useState<ArtifactBytesState>({ bytes: null, loading: true, error: null });
  // Retry: bumping this re-runs the read for the same path.
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const changes = useContext(FileReloadContext);
  const readPath = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // A re-read of the same file keeps what is on screen until the new bytes arrive.
    const samePath = readPath.current === absolutePath;
    readPath.current = absolutePath;
    setState((prev) => (samePath && prev.bytes ? prev : { bytes: null, loading: true, error: null }));
    // Unchanged bytes keep the old object, so a viewer does not reparse or lose its place
    // (a change event also follows a plain read of the file).
    const show = (next: Uint8Array) => setState((prev) => (prev.bytes && sameBytes(prev.bytes, next)
      ? prev : { bytes: next, loading: false, error: null }));
    const readBinary = window.claude?.artifacts?.readBinary;
    if (typeof readBinary !== 'function') {
      setState({ bytes: null, loading: false, error: 'unavailable' });
      return;
    }
    // raw: a computer window gets bytes directly (no base64 work); a phone's bridge ignores it.
    readBinary(absolutePath, { raw: true })
      .then((res: any) => {
        if (cancelled) return;
        if (res?.ok && res.bytes instanceof Uint8Array) {
          // Viewers read `bytes.buffer` whole, so copy a view into a larger buffer.
          const b: Uint8Array = res.bytes;
          show(b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice());
        } else if (res?.ok && typeof res.base64 === 'string') {
          show(base64ToBytes(res.base64));
        } else {
          setState({ bytes: null, loading: false, error: res?.error ?? 'read-failed', sizeBytes: res?.sizeBytes });
        }
      })
      .catch((e: any) => {
        if (!cancelled) setState({ bytes: null, loading: false, error: String(e?.message ?? e) });
      });
    return () => { cancelled = true; };
  }, [absolutePath, attempt, changes]);

  return { ...state, reload };
}
