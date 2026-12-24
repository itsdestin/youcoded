// The words for a file-read refusal code, shared by the file pane and a path tapped in chat so
// they cannot disagree. Unknown codes are shown as sent, never guessed at.
function describeFsCode(code: unknown): string {
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  if (code === 'ELOOP') return 'its folder shortcuts loop back on each other';
  // Anything else is shown as the platform reported it — never re-worded into a guess.
  return typeof code === 'string' && code ? code : 'no detail was given';
}

export function describeReadError(error: unknown, code?: unknown): string {
  // A phone asked for a file on the computer's deny list (keys, saved logins, .git).
  if (error === 'kept-on-computer') {
    return 'This file is kept on the computer and isn’t available over remote access.';
  }
  if (error === 'protected-path') {
    return 'YouCoded won’t open this file because it’s in a protected location (like saved passwords, keys or settings folders).';
  }
  // Written through `../` and outside every project folder (read-service.ts). The file exists.
  // Names no location: the answer also reaches remote browsers.
  if (error === 'outside-projects') {
    return 'YouCoded won’t open this file because it’s outside your project folders.';
  }
  // Inside a saved folder, but not one inside the home folder.
  if (error === 'not-in-home-project') {
    return 'YouCoded only opens files like this when they’re inside a project folder in your home folder.';
  }
  // The check itself failed. Only the filesystem's own error is reported.
  if (error === 'record-unreadable') {
    return `YouCoded couldn’t check this file (${describeFsCode(code)}).`;
  }
  // A folder, device or pipe (main/regular-file.ts).
  if (error === 'not-a-file') {
    return 'YouCoded can’t show this because it isn’t an ordinary file.';
  }
  if (error === 'permission-denied') {
    return 'This computer didn’t allow YouCoded to read this file.';
  }
  if (error === 'artifact-not-found') {
    return 'YouCoded couldn’t find this file in the project.';
  }
  return `Couldn’t read this file: ${String(error ?? 'unknown error')}`;
}
