// A file dropped on the terminal types its path into the program (TerminalView.tsx), as terminals do.
import type { DragEvent } from 'react';

const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/** A path as one word to a shell or Claude Code. null for a name holding a line break or another control
 *  character, which would act as typing. */
export function typedPath(path: string, windows: boolean): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) return null;
  // A backslash is a folder separator on Windows only; anywhere else a shell swallows it unquoted.
  if ((windows ? /^[\w./\\:-]+$/ : /^[\w./:-]+$/).test(path)) return path;
  // Windows double quotes still expand $ and ` in PowerShell.
  if (windows) return /[$`]/.test(path) ? `'${path.replace(/'/g, "''")}'` : `"${path}"`;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

export function terminalFileDrop(paste: (text: string) => void) {
  return {
    // Taken on every screen: a browser would otherwise open the file in place of the app.
    onDragOver: (e: DragEvent) => { if (carriesFiles(e)) e.preventDefault(); },
    onDrop: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      // Only the computer's own window knows where a file is.
      const pathForFile = window.claude?.dialog?.pathForFile;
      if (!pathForFile) return;
      const windows = navigator.platform?.startsWith('Win') ?? false;
      const words = Array.from(e.dataTransfer.files)
        .map((f) => { const p = pathForFile(f); return p ? typedPath(p, windows) : null; })
        .filter((w): w is string => !!w);
      if (words.length) paste(words.join(' ') + ' ');
    },
  };
}
