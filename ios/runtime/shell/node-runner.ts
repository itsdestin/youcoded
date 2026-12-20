// node-runner.ts — runs ONE JavaScript program for the built-in shell's `node` command, on its own worker thread.
//
// WHY (2026-12-07, Destin: "a much more robust set of tools providing closer desktop/android parity", card #89): an
// iPhone cannot start the `node` program, but the app IS a Node, so a script can run on a thread of it. This file is
// that thread's start: it makes the thread look like a fresh `node script.js` (arguments, working folder, files) and
// then hands over to the script. The build injects the phone's fills in front of it (ios-prelude.ts), so `fetch` and
// the newer built-ins a script expects are already in place.
//
// What differs from a computer's node, and why:
//   - Relative file paths. A thread cannot change its working folder (Node forbids it), and the app's own is not the
//     shell's. So `fs` is wrapped: a relative path is read against the shell's folder, as a script expects.
//   - Files. The same rule as the shell: only Documents and the temp folder, and never a credential file. This is
//     honest friction, not a sandbox (the same words the desktop's tools use): it stops a script reaching the app's
//     own stores by accident or by a careless instruction.
//   - No other programs (child_process fails on an iPhone), no add-ons compiled for a computer.
import { workerData } from 'worker_threads';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { Readable } from 'stream';
import Module, { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { isCredentialPath } from '../../../desktop/src/main/harness/tools/credential-paths';

export interface NodeJob {
  mode: 'file' | 'eval' | 'print';
  /** The script file (mode 'file'), already absolute. */
  file?: string;
  /** The code given with -e or -p. */
  code?: string;
  args: string[];
  cwd: string;
  /** Every spelling of the folders a script may use (Documents and temp, logical and real paths). */
  roots: string[];
  /** What was piped in, as bytes in a latin1 string (the shell's own form). */
  stdin: string;
  /** Every spelling of Documents, where the credential-file names are anchored. */
  homes: string[];
}

const job = workerData as NodeJob;

// --- The working folder and the arguments, as a script expects to find them.
process.cwd = () => job.cwd;
process.argv = ['node', ...(job.mode === 'file' ? [job.file!] : []), ...job.args];
(process as { title: string }).title = 'node';

// --- What was piped in. WHY not the thread's own input stream: input that a script never reads keeps such a thread
// alive for ever (measured 2026-12-07), where a real `node` simply ends. So the piped text is handed over as data and
// becomes a stream only if the script asks for `process.stdin`; `fs.readFileSync(0)` and '/dev/stdin' read it too.
const piped = Buffer.from(job.stdin ?? '', 'latin1');
let stdinStream: Readable | undefined;
Object.defineProperty(process, 'stdin', { configurable: true, get: () => (stdinStream ??= Object.assign(Readable.from(piped.length ? [piped] : []), { isTTY: false, fd: 0 })) });
const isStdin = (p: unknown) => p === 0 || p === '/dev/stdin';

// --- Files: relative paths against the shell's folder; only the allowed folders; never a credential file.
const realpathNative = fs.realpathSync.native; // taken before `fs` is wrapped below
const inside = (p: string) => job.roots.some((r) => p === r || p.startsWith(r + '/'));
function refuse(p: string): never {
  const e = new Error(`ENOENT: no such file or directory, '${p}' (a script on this iPhone can use only the Documents and temp folders, and no credential files)`) as NodeJS.ErrnoException;
  e.code = 'ENOENT'; e.errno = -2; e.path = p;
  throw e;
}
function allowed(given: unknown): unknown {
  let text: string;
  if (typeof given === 'string') text = given;
  else if (given instanceof URL && given.protocol === 'file:') text = decodeURIComponent(given.pathname);
  else if (Buffer.isBuffer(given)) text = given.toString();
  else return given; // a file descriptor or something this layer does not understand: Node decides
  const full = path.resolve(job.cwd, text);
  if (!inside(full) || job.homes.some((h) => isCredentialPath(full, h))) refuse(text);
  // A link inside the folders may point out of them, or at a credential file under another name.
  let real = full;
  try { real = realpathNative(full); } catch { /* benign: the file does not exist yet (it is about to be made) */ }
  if (real !== full && (!inside(real) || job.homes.some((h) => isCredentialPath(real, h)))) refuse(text);
  return full;
}
/** Which arguments of each `fs` call are paths (the rest take one path first). */
const TWO_PATHS = new Set(['rename', 'copyFile', 'link', 'cp', 'symlink']);
const NO_PATH = new Set(['close', 'read', 'write', 'fsync', 'fdatasync', 'fstat', 'ftruncate', 'futimes', 'fchmod', 'fchown', 'readv', 'writev', 'createReadStream', 'createWriteStream', 'watchFile', 'unwatchFile']);
function wrapAll(target: Record<string, unknown>): void {
  for (const name of Object.keys(target)) {
    const original = target[name];
    const base = name.replace(/Sync$/, '');
    if (typeof original !== 'function' || NO_PATH.has(base) || /^[A-Z_]/.test(name) || name === 'promises') continue;
    target[name] = function wrapped(this: unknown, ...args: unknown[]) {
      if (base === 'readFile' && isStdin(args[0])) {
        const enc = typeof args[1] === 'string' ? args[1] : (args[1] as { encoding?: BufferEncoding } | undefined)?.encoding;
        const data = enc ? piped.toString(enc as BufferEncoding) : Buffer.from(piped);
        const cb = args[args.length - 1];
        if (name === 'readFileSync') return data;
        if (typeof cb === 'function') { setImmediate(() => (cb as (e: null, d: unknown) => void)(null, data)); return undefined; }
        return Promise.resolve(data);
      }
      // symlink(target, path): the first argument is what the link will say, the second is where it is made.
      if (base === 'symlink') { if (args.length > 1) args[1] = allowed(args[1]); }
      else {
        if (args.length > 0) args[0] = allowed(args[0]);
        if (TWO_PATHS.has(base) && args.length > 1) args[1] = allowed(args[1]);
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    // Keep what hangs off the original (realpathSync.native, the promisified form of exists, ...).
    for (const key of Reflect.ownKeys(original)) {
      if (key === 'length' || key === 'name' || key === 'prototype') continue;
      Object.defineProperty(target[name], key, Object.getOwnPropertyDescriptor(original, key)!);
    }
  }
}
wrapAll(fs as unknown as Record<string, unknown>);
wrapAll(fs.promises as unknown as Record<string, unknown>);
for (const name of ['createReadStream', 'createWriteStream'] as const) {
  const original = fs[name] as (...a: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>)[name] = (p: unknown, ...rest: unknown[]) => original(allowed(p), ...rest);
}
// `require('/some/file.json')` reads a file without going through `fs`: hold it to the same folders.
const moduleInternals = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = moduleInternals._resolveFilename;
moduleInternals._resolveFilename = function (request: string, ...rest: unknown[]) {
  const found = resolveFilename.call(this, request, ...rest);
  if (path.isAbsolute(found) && (!inside(found) || job.homes.some((h) => isCredentialPath(found, h)))) refuse(request);
  return found;
};

// --- Run it. An error the script does not catch ends this thread; the shell prints it and reports exit code 1.
// WHY `new Function` for import(): the build turns a written `import()` into `require()`, which cannot load a module
// file; this one stays a real import.
const realImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
const isModuleFile = (file: string): boolean => {
  if (file.endsWith('.mjs')) return true;
  if (file.endsWith('.cjs')) return false;
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).type === 'module'; } catch { /* benign: no package.json here; look one folder up */ }
    if (dir === path.dirname(dir) || !inside(dir)) return false;
  }
};

if (job.mode === 'file') {
  const file = allowed(job.file!) as string;
  if (isModuleFile(file)) void realImport(pathToFileURL(file).href);
  else createRequire(file)(file);
} else {
  const g = globalThis as Record<string, unknown>;
  const here = path.join(job.cwd, '[eval]');
  g.require = createRequire(here);
  // Spelled in two pieces: the build rewrites the plain words into this bundle's own location.
  g['__file' + 'name'] = '[eval]';
  g['__dir' + 'name'] = job.cwd;
  g.module = { exports: {} };
  g.exports = (g.module as { exports: unknown }).exports;
  const value = vm.runInThisContext(job.code ?? '', { filename: '[eval]' });
  if (job.mode === 'print') console.log(value);
}
