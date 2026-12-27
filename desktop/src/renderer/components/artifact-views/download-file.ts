import { announce } from '../../utils/announce';
import { getCapabilities, isRemoteMode } from '../../platform';

// Save a copy of a file to THIS device; one helper so the places offering it cannot drift.
// The channel resolves when the host accepts; the browser's own download shows progress, so
// the toast is the only acknowledgement of the tap.
/** The host's refusal codes (remote-download.ts, remote-server.ts) in words. 'not-allowed'
 *  covers several causes, so it names none; unknown codes are never guessed at. */
const REFUSALS: Record<string, string> = {
  'busy': 'two downloads are already running on this connection. Wait for one to finish.',
  'sensitive': 'it’s in a private location (like keys, passwords or .env files) that remote access never sends.',
  'outside-roots': 'this file is outside the folders remote access can read.',
  'not-a-file': 'that isn’t a file.',
  'orphan': 'the file is no longer on the computer.',
  'kept-on-computer': 'this file is kept on the computer and isn’t sent over remote access.',
  'not-allowed': 'the computer won’t send this file.',
  'no path': 'the file has no path.',
};

// Phone-only calls are not part of the shared bridge type.
const androidApp = () => (window as any).claude?.android as { shareFile?: (path: string) => Promise<{ ok: boolean; reason?: string }> } | undefined;

/** How a file leaves this screen: a computer's file is downloaded to the phone; the phone app's own is shared out. */
export function fileExit(): 'Download' | 'Share' | null {
  if (isRemoteMode()) return 'Download';
  return getCapabilities().shareFiles && androidApp()?.shareFile ? 'Share' : null;
}

async function shareFile(absolutePath: string, name: string): Promise<void> {
  try {
    const res = await androidApp()!.shareFile!(absolutePath);
    // Success says nothing: the share sheet is on screen.
    if (!res?.ok) announce(res?.reason ? `Couldn’t share ${name}. ${res.reason}` : `Couldn’t share ${name}.`, { durationMs: 5000 });
  } catch (err) {
    console.warn('[share] failed:', err);
    announce(`Couldn’t share ${name}.`, { durationMs: 5000 });
  }
}

export async function downloadFile(absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }): Promise<void> {
  const name = absolutePath.split(/[\\/]/).pop() ?? absolutePath; // a Windows computer's path
  if (fileExit() === 'Share') return shareFile(absolutePath, name);
  const download = window.claude?.artifacts?.download;
  if (typeof download !== 'function') {
    announce(`Download isn’t available here.`);
    return;
  }
  try {
    const res = await download(absolutePath, opts);
    if (res && res.ok) {
      announce(`Saving ${name} to this device…`);
    } else {
      // An unknown host string is technical text: log it, do not show it.
      const code = typeof res?.error === 'string' ? res.error : null;
      const reason = code ? (REFUSALS[code] ?? null) : null;
      if (code && !reason) console.warn('[download] refused:', code);
      announce(reason ? `Couldn’t download ${name}: ${reason}` : `Couldn’t download ${name}.`, { durationMs: 5000 });
    }
  } catch (err: any) {
    // A thrown error's message is technical text: log it, show the plain sentence.
    console.warn('[download] failed:', err);
    announce(`Couldn’t download ${name}.`, { durationMs: 5000 });
  }
}

// MESH-STANDIN(P10): whether this screen can offer Download for a file.
export function canDownload(): boolean { return false; }
