// Runs ONE Python program (Pyodide) in a worker of the app's page: the backend's Node has no
// WebAssembly. One worker per run, so ending it is Stop. The shell sends the folder's files and writes
// back changes. Packages are fetched at import and not kept.
import { loadPyodide } from './pyodide.mjs';

const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function bytesToB64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
}
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const DRIVER = `
import sys, runpy, traceback
def __yc_run(mode, target, argv):
    sys.argv = list(argv)
    try:
        if mode == 'file':
            runpy.run_path(target, run_name='__main__')
        elif mode == 'module':
            runpy.run_module(target, run_name='__main__', alter_sys=True)
        else:
            exec(compile(target, '<string>', 'exec'), {'__name__': '__main__'})
        return 0
    except SystemExit as e:
        if e.code is None: return 0
        if isinstance(e.code, int): return e.code
        print(e.code, file=sys.stderr)
        return 1
    except BaseException:
        traceback.print_exc()
        return 1
    finally:
        sys.stdout.flush(); sys.stderr.flush()
`;

self.onmessage = async (event) => {
  const job = event.data;
  const out = [];
  const err = [];
  const result = { stdout: '', stderr: '', exitCode: 1, written: [], removed: [] };
  try {
    const py = await loadPyodide({
      indexURL: new URL('./', import.meta.url).href,
      // Packages are not shipped in the app (they are large): they come from Pyodide's own published copy.
      packageBaseUrl: job.packageBaseUrl,
      env: { HOME: job.home, TMPDIR: '/tmp', LANG: 'C.UTF-8', PYTHONUNBUFFERED: '1' },
    });
    py.setStdout({ write: (buf) => { out.push(buf.slice()); return buf.length; } });
    py.setStderr({ write: (buf) => { err.push(buf.slice()); return buf.length; } });
    const piped = b64ToBytes(job.stdin ?? '');
    let at = 0;
    py.setStdin({ read: (buf) => { const n = Math.min(buf.length, piped.length - at); buf.set(piped.subarray(at, at + n)); at += n; return n; } });

    // The working folder, as the shell sees it.
    const before = new Map();
    py.FS.mkdirTree(job.cwd);
    for (const dir of job.dirs ?? []) py.FS.mkdirTree(dir);
    for (const f of job.files ?? []) {
      const bytes = b64ToBytes(f.b64);
      py.FS.mkdirTree(f.path.slice(0, f.path.lastIndexOf('/')) || '/');
      py.FS.writeFile(f.path, bytes);
      before.set(f.path, bytes);
    }
    py.FS.chdir(job.cwd);

    // Fetch what the program imports. A package nobody publishes for Pyodide is tried from PyPI (plain Python only).
    const source = job.mode === 'code' ? job.target : job.mode === 'file' ? py.FS.readFile(job.target, { encoding: 'utf8' }) : `import ${job.target.split('.')[0]}`;
    try {
      await py.loadPackagesFromImports(source, { messageCallback: () => {}, errorCallback: () => {} });
      const missing = py.runPython(`
import importlib.util
from pyodide.code import find_imports
[m for m in find_imports(${JSON.stringify(source)}) if importlib.util.find_spec(m.split('.')[0]) is None]
`).toJs();
      if (missing.length) {
        await py.loadPackage('micropip', { messageCallback: () => {}, errorCallback: () => {} });
        const micropip = py.pyimport('micropip');
        for (const name of missing) {
          try { await micropip.install(name); } catch { /* the program's own ImportError says what is missing */ }
        }
      }
    } catch { /* offline, or a source that does not parse: the program's own error is the honest one */ }

    py.runPython(DRIVER);
    result.exitCode = py.globals.get('__yc_run')(job.mode, job.target, py.toPy(job.argv));

    // What changed under the working folder.
    const seen = new Set();
    const walk = (dir) => {
      for (const name of py.FS.readdir(dir)) {
        if (name === '.' || name === '..') continue;
        const full = `${dir === '/' ? '' : dir}/${name}`;
        const mode = py.FS.lstat(full).mode;
        if (py.FS.isDir(mode)) { walk(full); continue; }
        if (!py.FS.isFile(mode)) continue;
        seen.add(full);
        const bytes = py.FS.readFile(full);
        const old = before.get(full);
        if (!old || !sameBytes(old, bytes)) result.written.push({ path: full, b64: bytesToB64(bytes) });
      }
    };
    walk(job.cwd);
    for (const path of before.keys()) if (!seen.has(path) && path.startsWith(job.cwd + '/')) result.removed.push(path);
  } catch (e) {
    err.push(new TextEncoder().encode(`python: could not run: ${e?.message ?? e}\n`));
  }
  const join = (parts) => { const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; } return bytesToB64(all); };
  result.stdout = join(out);
  result.stderr = join(err);
  self.postMessage(result);
};
