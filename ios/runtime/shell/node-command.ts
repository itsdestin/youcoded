// node-command.ts — the built-in shell's `node`: runs a JavaScript file (or -e / -p code) on a thread of the app.
// The thread's own start-up is node-runner.ts, which explains what differs from a computer's node and why.
import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import { defineCommand, latin1FromBytes } from 'just-bash';
import type { NodeJob } from './node-runner';

export interface NodeCommandConfig {
  /** Where the built runner is (dist/ios-shell/node-runner.js). */
  runnerPath: string;
  roots: string[];
  homes: string[];
  /** The fresh environment the shell itself runs with; the backend's own never reaches a script. */
  env: Record<string, string>;
}

const USAGE = 'usage: node FILE [ARGS...]   |   node -e CODE   |   node -p EXPRESSION   |   ... | node -\n' +
  'JavaScript runs inside the app (Node 18, no add-ons compiled for a computer, no other programs). There is no interactive mode.\n';
const MAX_OUTPUT = 16 * 1024 * 1024;

export function nodeCommand(cfg: NodeCommandConfig) {
  return defineCommand('node', async (args, ctx) => {
    let mode: NodeJob['mode'] = 'file';
    let code: string | undefined;
    let file: string | undefined;
    let rest: string[] = [];
    let usedAsCode = false;
    const stdin = ctx.stdin ? latin1FromBytes(ctx.stdin) : '';
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-v' || a === '--version') return { stdout: `${process.version} (built into YouCoded)\n`, stderr: '', exitCode: 0 };
      if (a === '-h' || a === '--help') return { stdout: USAGE, stderr: '', exitCode: 0 };
      if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') {
        mode = a.startsWith('-p') || a === '--print' ? 'print' : 'eval';
        code = args[++i];
        if (code === undefined) return { stdout: '', stderr: `node: ${a} needs the code to run\n`, exitCode: 9 };
        rest = args.slice(i + 1);
        break;
      }
      if (a === '-') { usedAsCode = true; mode = 'eval'; code = Buffer.from(stdin, 'latin1').toString('utf8'); rest = args.slice(i + 1); break; }
      if (a === '--') continue;
      if (a.startsWith('-')) return { stdout: '', stderr: `node: the option ${a} is not available in the built-in node\n${USAGE}`, exitCode: 9 };
      file = path.resolve(ctx.cwd, a);
      rest = args.slice(i + 1);
      break;
    }
    if (mode === 'file' && !file) {
      if (!stdin) return { stdout: '', stderr: USAGE, exitCode: 9 };
      usedAsCode = true; mode = 'eval'; code = Buffer.from(stdin, 'latin1').toString('utf8');
    }
    if (mode === 'file') {
      let found = file!;
      // Like node: `node app` finds app.js.
      if (!fs.existsSync(found) && fs.existsSync(found + '.js')) found += '.js';
      if (!fs.existsSync(found) || !fs.statSync(found).isFile()) return { stdout: '', stderr: `node: cannot find the file ${args.find((x) => !x.startsWith('-'))}\n`, exitCode: 1 };
      file = found;
    }

    // Piped input is the script's standard input, unless it WAS the script (`... | node`, `node -`).
    const job: NodeJob = { mode, file, code, args: rest, cwd: ctx.cwd, roots: cfg.roots, homes: cfg.homes, stdin: usedAsCode ? '' : stdin };
    return new Promise((resolve) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let crashed = '';
      let worker: Worker;
      try {
        worker = new Worker(cfg.runnerPath, {
          workerData: job, stdout: true, stderr: true, env: cfg.env,
          // WHY a ceiling: a script that fills memory must end with an error of its own, not take the whole app with it.
          resourceLimits: { maxOldGenerationSizeMb: 512 },
        });
      } catch (e) {
        resolve({ stdout: '', stderr: `node: could not start: ${(e as Error)?.message ?? e}\n`, exitCode: 1 });
        return;
      }
      const keep = (list: Buffer[]) => (chunk: Buffer) => {
        if (size > MAX_OUTPUT) return;
        size += chunk.length;
        list.push(chunk);
        if (size > MAX_OUTPUT) { err.push(Buffer.from('\nnode: output passed 16 MB; the script was stopped\n')); void worker.terminate(); }
      };
      worker.stdout.on('data', keep(out));
      worker.stderr.on('data', keep(err));
      worker.once('error', (e) => { crashed = `${(e as Error)?.stack ?? e}\n`; });
      worker.once('exit', (exitCode) => {
        // The output streams deliver their last piece a moment after the thread ends.
        setImmediate(() => resolve({
          stdout: Buffer.concat(out).toString('latin1'), stdoutKind: 'bytes',
          stderr: Buffer.concat(err).toString('utf8') + crashed,
          exitCode: crashed && exitCode === 0 ? 1 : exitCode,
        }));
      });
    });
  });
}
