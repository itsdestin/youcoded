// python-command.ts — the built-in shell's `python` / `python3` (and what `pip` says).
//
// WHY it leaves the shell (2026-12-07, card #89): Python on an iPhone is Pyodide, which needs WebAssembly, and only
// the app's page has that (see ios/runtime/python/python-worker.mjs). So this command packs the working folder's
// files, asks the app to run the program in the page (`pyRun`, relayed by adapter.ts), and writes back the files
// the program changed. Files go through the shell's own file layer both ways, so the same folders and the same
// credential rule apply as to every other command.
import { defineCommand, latin1FromBytes } from 'just-bash';
import type { AskApp } from './net-commands';

/** Pyodide's own published packages (numpy, pandas, …), fetched when a program imports one. Must match the version
 *  in package.json; desktop/tests/ios-shell.test.ts pins the two together. */
export const PYODIDE_VERSION = '314.0.8';
const PACKAGES = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

const MAX_BYTES = 24 * 1024 * 1024;
const MAX_FILES = 3000;
/** Folders a program does not need and that are often huge. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache']);
const USAGE = 'usage: python FILE [ARGS...]   |   python -c CODE   |   python -m MODULE [ARGS...]   |   ... | python -\n' +
  'Python runs inside the app (Pyodide). It sees the current folder and what is under it; packages are fetched when a program imports them. There is no interactive mode.\n';

interface PyResult { stdout: string; stderr: string; exitCode: number; written: Array<{ path: string; b64: string }>; removed: string[] }
type Result = { stdout: string; stderr: string; exitCode: number; stdoutKind?: 'bytes' };
const fail = (stderr: string, exitCode = 1): Result => ({ stdout: '', stderr, exitCode });

let nextJob = 1;

function pythonCommand(name: string, askApp: AskApp) {
  return defineCommand(name, async (args, ctx) => {
    const stdin = ctx.stdin ? latin1FromBytes(ctx.stdin) : '';
    let mode: 'file' | 'code' | 'module' = 'file';
    let target = '';
    let argv: string[] = [];
    let stdinIsCode = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-V' || a === '--version') return { stdout: `Python (Pyodide ${PYODIDE_VERSION}, built into YouCoded)\n`, stderr: '', exitCode: 0 };
      if (a === '-h' || a === '--help') return { stdout: USAGE, stderr: '', exitCode: 0 };
      if (a === '-c') { mode = 'code'; target = args[i + 1] ?? ''; argv = ['-c', ...args.slice(i + 2)]; break; }
      if (a === '-m') { mode = 'module'; target = args[i + 1] ?? ''; argv = [target, ...args.slice(i + 2)]; break; }
      if (a === '-') { mode = 'code'; stdinIsCode = true; target = Buffer.from(stdin, 'latin1').toString('utf8'); argv = ['-', ...args.slice(i + 1)]; break; }
      if (a === '-u' || a === '-B' || a === '-q' || a === '-E' || a === '-s') continue; // harmless on a computer, meaningless here
      if (a.startsWith('-')) return fail(`${name}: the option ${a} is not available in the built-in Python\n${USAGE}`, 2);
      target = ctx.fs.resolvePath(ctx.cwd, a);
      argv = [a, ...args.slice(i + 1)];
      break;
    }
    if (!target) {
      if (!stdin) return fail(USAGE, 2);
      mode = 'code'; stdinIsCode = true; target = Buffer.from(stdin, 'latin1').toString('utf8'); argv = [''];
    }
    if (mode === 'module' && (target === 'pip' || target === 'venv' || target === 'ensurepip')) {
      return fail(`${name} -m ${target}: nothing can be installed for good on this iPhone. A package is fetched by itself when a program imports it (numpy, pandas, matplotlib and most plain-Python packages work).\n`, 1);
    }
    if (mode === 'file' && !(await ctx.fs.exists(target))) return fail(`${name}: can't open file '${argv[0]}': No such file or directory\n`, 2);

    // The working folder goes in with the job.
    const files: Array<{ path: string; b64: string }> = [];
    const dirs: string[] = [];
    let total = 0;
    let tooMuch = '';
    const pack = async (dir: string): Promise<void> => {
      for (const child of await ctx.fs.readdir(dir)) {
        if (tooMuch) return;
        const full = `${dir === '/' ? '' : dir}/${child}`;
        let st;
        try { st = await ctx.fs.stat(full); } catch { continue; /* a broken link or a hidden credential file: not the program's to read */ }
        if (st.isDirectory) { if (!SKIP_DIRS.has(child)) { dirs.push(full); await pack(full); } continue; }
        if (!st.isFile) continue;
        total += st.size;
        if (total > MAX_BYTES || files.length >= MAX_FILES) { tooMuch = `${name}: this folder holds more than Python can be handed on this iPhone (24 MB or 3,000 files). Run it from a smaller folder: cd into the one with the files it needs.\n`; return; }
        files.push({ path: full, b64: Buffer.from(await ctx.fs.readFileBuffer(full)).toString('base64') });
      }
    };
    await pack(ctx.cwd);
    if (tooMuch) return fail(tooMuch, 1);
    // A script given by a path outside the working folder still has to be there to run.
    if (mode === 'file' && !files.some((f) => f.path === target)) files.push({ path: target, b64: Buffer.from(await ctx.fs.readFileBuffer(target)).toString('base64') });

    const job = {
      id: `py-${Date.now()}-${nextJob++}`, mode, target, argv, cwd: ctx.cwd, home: ctx.env.get('HOME') ?? ctx.cwd,
      files, dirs, stdin: stdinIsCode ? '' : Buffer.from(stdin, 'latin1').toString('base64'), packageBaseUrl: PACKAGES,
    };
    let r: PyResult;
    try {
      // Long: a first import of a big package downloads it. Stop still ends it at once (adapter.ts sends pyStop).
      r = await askApp<PyResult>('pyRun', job, 30 * 60_000);
    } catch (e) {
      return fail(`${name}: Python runs in the app's page, and the page could not be reached (${(e as Error)?.message ?? e}).\n`, 1);
    }
    let trouble = '';
    for (const f of r.written ?? []) {
      try {
        await ctx.fs.mkdir(f.path.slice(0, f.path.lastIndexOf('/')) || '/', { recursive: true });
        await ctx.fs.writeFile(f.path, Buffer.from(f.b64, 'base64'));
      } catch (e) { trouble += `${name}: the program wrote ${f.path}, but it could not be saved: ${(e as Error)?.message ?? e}\n`; }
    }
    for (const p of r.removed ?? []) {
      try { await ctx.fs.rm(p, { force: true }); } catch { /* benign: already gone */ }
    }
    return {
      stdout: Buffer.from(r.stdout ?? '', 'base64').toString('latin1'), stdoutKind: 'bytes',
      stderr: Buffer.from(r.stderr ?? '', 'base64').toString('utf8') + trouble,
      exitCode: typeof r.exitCode === 'number' ? r.exitCode : 1,
    };
  });
}

const pip = (name: string) => defineCommand(name, async () => fail(
  `${name}: nothing can be installed for good on this iPhone, and nothing needs to be: a package is fetched by itself when a program imports it (numpy, pandas, matplotlib and most plain-Python packages work).\n`, 1));

export function pythonCommands(askApp: AskApp) {
  return [pythonCommand('python', askApp), pythonCommand('python3', askApp), pip('pip'), pip('pip3')];
}
