import { announce } from '../../utils/announce';
import { getCapabilities, deviceNoun, isRemoteMode } from '../../platform';
import { phoneOs } from '../../android-page';

// The Android app on its own: the file is on this phone already, and Download copies it into the phone's Downloads.
// (deviceNoun also answers for the practice app's Android switch; the iPhone app has no saving yet)
const savesToThisPhone = (): boolean => !isRemoteMode() && deviceNoun() === 'phone' && phoneOs() !== 'ios';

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

// How a file leaves this screen. Another device's file is downloaded here; the phone app's own can be saved
// to the phone's Downloads or shared out, so it offers both.
export const canDownload = (): boolean => isRemoteMode() || savesToThisPhone();
export const canShare = (): boolean => !isRemoteMode() && getCapabilities().shareFiles && !!androidApp()?.shareFile;

export async function shareFile(absolutePath: string): Promise<void> {
  const name = absolutePath.split(/[\\/]/).pop() ?? absolutePath;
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
  const download = window.claude?.artifacts?.download;
  if (typeof download !== 'function') {
    announce(`Download isn’t available here.`);
    return;
  }
  try {
    const here = savesToThisPhone();
    // WHY said first here: the phone answers only once the file is written, which takes a while for a big one
    if (here) announce(`Saving ${name} to this device…`);
    const res = await download(absolutePath, opts);
    if (res && res.ok) {
      announce(here ? `Saved to Downloads/${res.name ?? name}` : `Saving ${name} to this device…`);
    } else {
      // An unknown host string is technical text: log it, do not show it.
      const code = typeof res?.error === 'string' ? res.error : null;
      // the reasons are written for another device's screen
      const reason = code && !here ? (REFUSALS[code] ?? null) : null;
      if (code && !reason) console.warn('[download] refused:', code);
      announce(reason ? `Couldn’t download ${name}: ${reason}` : `Couldn’t download ${name}.`, { durationMs: 5000 });
    }
  } catch (err: any) {
    // A thrown error's message is technical text: log it, show the plain sentence.
    console.warn('[download] failed:', err);
    announce(`Couldn’t download ${name}.`, { durationMs: 5000 });
  }
}
