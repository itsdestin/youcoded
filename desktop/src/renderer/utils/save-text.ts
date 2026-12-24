// Put a text file on THIS device, for a screen that is not the computer's own window: the phone app asks its own
// save box (its page cannot download words it built itself), a browser downloads it. False = the person cancelled.
import { hasAndroidHost, saveTextOnPhone } from '../android-local-bridge';

export async function saveTextHere(fileName: string, text: string): Promise<boolean> {
  if (hasAndroidHost()) return saveTextOnPhone(fileName, text);
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  try { a.click(); } finally { a.remove(); }
  // The download reads the address after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
