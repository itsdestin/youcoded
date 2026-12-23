// Use these instead of shell.openExternal / shell.openPath: they show a page or document and never run anything.
import fs from 'fs';
import path from 'path';
import { shell } from 'electron';

// ── Addresses ────────────────────────────────────────────────────────────────

/** Web pages and (when allowed) mail only: other schemes can start programs. Parsed, never a prefix test. */
export function isSafeExternalUrl(url: unknown, opts: { mailto?: boolean } = {}): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 8192) return false;
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { return false; }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true;
  return parsed.protocol === 'mailto:' && opts.mailto !== false;
}

/** False (nothing opened) for a refused address. */
export async function safeOpenExternal(url: unknown, opts: { mailto?: boolean } = {}): Promise<boolean> {
  if (!isSafeExternalUrl(url, opts)) {
    console.warn('[safe-open] refused to open a non-web address');
    return false;
  }
  await shell.openExternal(url.trim());
  return true;
}

// ── Files ────────────────────────────────────────────────────────────────────

// Types the OS runs, installs, mounts or imports when "opening". A refuse list, because people open hundreds of
// document types. Includes types that only run on some systems.
export const RISKY_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows programs, installers and shortcuts
  'exe', 'com', 'scr', 'pif', 'msi', 'msp', 'mst', 'msix', 'msixbundle', 'appx', 'appxbundle', 'appinstaller',
  'lnk', 'url', 'dll', 'sys', 'cpl', 'msc', 'gadget', 'application', 'appref-ms', 'xbap', 'job', 'inf', 'reg',
  'settingcontent-ms', 'library-ms', 'search-ms', 'diagcab', 'diagpkg', 'theme', 'themepack', 'chm', 'hta', 'rdp', 'rdg',
  // Windows scripts
  'bat', 'cmd', 'ps1', 'ps1xml', 'ps2', 'ps2xml', 'psc1', 'psc2', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'wsc', 'ws',
  // Disk images the OS mounts on open
  'iso', 'img', 'vhd', 'vhdx', 'dmg',
  // macOS and Linux programs, packages and launchers
  'app', 'command', 'tool', 'workflow', 'action', 'scpt', 'scptd', 'applescript', 'osx', 'pkg', 'mpkg', 'mobileconfig',
  'sh', 'bash', 'zsh', 'fish', 'csh', 'ksh', 'run', 'bin', 'out', 'elf', 'appimage', 'desktop', 'deb', 'rpm',
  'flatpak', 'flatpakref', 'snap', 'webloc', 'inetloc', 'fileloc', 'terminal',
  // Interpreter scripts that run when double-clicked on some systems
  'py', 'pyw', 'pyz', 'pyc', 'pl', 'rb', 'tcl', 'jar', 'jnlp',
  // Browser extensions install themselves
  'crx', 'xpi',
]);

/** The extension a file system will act on: lower-cased, with the trailing dots and spaces Windows ignores removed. */
function openExtension(filePath: string): string {
  const base = path.basename(filePath).replace(/[. \t]+$/, '');
  const dot = base.lastIndexOf('.');
  return dot <= 0 && !base.startsWith('.') ? '' : base.slice(dot + 1).toLowerCase();
}

/** Judges the given name AND a link's target, plus executable extensionless files. */
export async function isRiskyToOpen(filePath: string): Promise<boolean> {
  const names = [filePath];
  try { const real = await fs.promises.realpath(filePath); if (real !== filePath) names.push(real); } catch { /* missing: judge the name only */ }
  if (names.some((n) => RISKY_OPEN_EXTENSIONS.has(openExtension(n)))) return true;
  if (process.platform !== 'win32') {
    try {
      const st = await fs.promises.stat(filePath);
      if (st.isFile() && (st.mode & 0o111) !== 0 && openExtension(filePath) === '') return true;
    } catch { /* missing: shell.openPath reports it */ }
  }
  return false;
}

/** shell.openPath's contract, but a program-like file is SHOWN in its folder. */
export async function openPathSafely(filePath: string): Promise<string> {
  if (await isRiskyToOpen(filePath)) {
    shell.showItemInFolder(filePath);
    return '';
  }
  return shell.openPath(filePath);
}
