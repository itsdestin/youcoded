// Decides whether a transcript-recorded file path is INTERNAL (inside the current project) or EXTERNAL, and produces
// the sidecar's path fields.
//
// A conversation resumed on another device carries that device's ABSOLUTE paths while the project folder sits elsewhere,
// so a plain "under the local root" test would file it as external and then "deleted". The project folder name is the
// same on every device, so it is used to remap such paths.
//
// Pure (no fs/path/os) so the renderer can import it. A wrong remap only reads "deleted".

export interface TrackedPathResolution {
  kind: 'internal' | 'external';
  /** Internal: forward-slash relative path under the project root ('' = the root
   *  itself). External: the basename, used only for display. */
  path: string;
  /** External only: the recorded absolute path (forward-slash). null for internal. */
  absolutePath: string | null;
}

export function resolveTrackedPath(recordedPath: string, projectRoot: string): TrackedPathResolution {
  const fwdPath = recordedPath.replace(/\\/g, '/');
  const fwdRoot = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normPath = fwdPath.toLowerCase();
  const normRoot = fwdRoot.toLowerCase();

  // 1. Same-device: the recorded path already lives under the local project root.
  if (normPath === normRoot) return { kind: 'internal', path: '', absolutePath: null };
  if (normRoot && normPath.startsWith(normRoot + '/')) {
    return { kind: 'internal', path: fwdPath.slice(fwdRoot.length + 1), absolutePath: null };
  }

  // 2. Cross-device remap: find the project folder name as a path segment and rebuild the tail against this device's root.
  //    Only for a cross-OS pair (Windows drive path vs POSIX): a same-OS external file that merely has the folder name in
  //    its path must not become a phantom "deleted" internal one, and this pure helper cannot check the disk.
  //    So same-OS devices with different home folders are not remapped.
  const recordedIsWindows = /^[a-zA-Z]:[\\/]/.test(recordedPath);
  const rootIsWindows = /^[a-zA-Z]:[\\/]/.test(projectRoot);
  // A relative path has no OS of its own: without this it would be remapped under a Windows root and could name the WRONG
  // file ('proj/notes.md' → 'notes.md', when proj/proj/notes.md was meant).
  const recordedIsAbsolute = recordedIsWindows || fwdPath.startsWith('/');
  if (recordedIsAbsolute && recordedIsWindows !== rootIsWindows) {
    const rootBase = fwdRoot.split('/').pop() || '';
    if (rootBase) {
      const segs = fwdPath.split('/');
      // Case-insensitive tolerates Windows drive/case drift across the OS boundary.
      const idx = segs.findIndex((s) => s.toLowerCase() === rootBase.toLowerCase());
      if (idx >= 0 && idx < segs.length - 1) {
        return { kind: 'internal', path: segs.slice(idx + 1).join('/'), absolutePath: null };
      }
    }
  }

  // 3. Relative path → internal: the harness tools resolve it against session.cwd, the same value passed here as the root.
  //    Internal, not an absolute external, so it survives a resume on another device.
  //    Must run AFTER step 2: 'C:/Users/...' is not absolute by POSIX rules, and joining it under the root would be worse.
  if (!recordedIsAbsolute && fwdPath !== '') {
    // A '..' segment would escape the root once joined, making a phantom internal file. Leave it external.
    if (!fwdPath.split('/').includes('..')) {
      return { kind: 'internal', path: fwdPath.replace(/^\.\//, ''), absolutePath: null };
    }
  }

  // 4. Genuinely external — store the absolute path canonical, basename for display.
  const basename = fwdPath.split('/').pop() || fwdPath;
  return { kind: 'external', path: basename, absolutePath: fwdPath };
}
