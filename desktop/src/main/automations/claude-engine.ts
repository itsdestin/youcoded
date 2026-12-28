// claude-engine.ts — carries out an automation's run on the person's own Claude Code (finishing Pages,
// step 4; build plan decision 2, "Claude lane"; design-review ruling 2).
//
// The person's unchanged `claude` program runs once, hidden, and the APP answers every permission question:
//
//   claude -p --input-format stream-json --output-format stream-json --verbose
//          --restricted --strict-mcp-config --settings <file> --tools <the run's tools>
//          --permission-prompts host --permission-prompt-tool stdio
//          --session-id <id> (or --resume <id>) --model <model> --append-system-prompt-file <the run's rules> [--add-dir <folder>…]
//
// How every step reaches the app (measured against Claude Code 2.1.325 on 2026-11-14, see
// youcoded/docs/cc-dependencies.md → Automations):
//   - `--restricted` ignores the person's own settings and hooks, so nothing they allowed in a chat reaches
//     a run, and YouCoded's chat hooks do not fire for it.
//   - On its own Claude Code runs commands it judges harmless (`echo hi`) WITHOUT asking anyone. The run's
//     settings file therefore carries one hook that answers "ask" for every tool call; with
//     `--permission-prompts host` each call then arrives here as a `can_use_tool` request on stdout, and
//     nothing happens until this file answers it on stdin.
//   - The answer comes from the same job-decide.ts the app's own models use, so an automation behaves the
//     same on every model (Destin: "the underlying engine … should be easily interchangeable").
//
// WHY the session IS saved (Destin, 2026-12-08: a Claude run should carry on after a restart, like the others):
// each run is started with a session id the app chose and wrote down (`--session-id`), in the automation's own
// work folder, so Claude Code saves it to a ~/.claude/projects folder that carries automation-sessions.ts's
// marker. Every place that lists that folder skips such folders, so a run never becomes a chat (an earlier
// version used `--no-session-persistence` for exactly that reason). After a restart the run is started again
// with `--resume <that id>`; steps that finished are not redone, and a step that was cut off is asked about
// first, in the same words the app's own models use. A saved session that cannot be resumed starts the run over
// (after asking), and the run list says "Started over".
// A finished or stopped run deletes its saved session at once; an automation's deletion deletes the rest.
//
// Rules of the road (plan-b#E-tos): the person signs in inside Claude Code; YouCoded never touches the
// login, never modifies the program and never resells usage. Runs count toward their plan's normal limits.
// A flag that this Claude Code does not know fails the run with the reason; it never runs unprotected.
import { testCopyFolderRefusal } from '../test-copy';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { siteKeyFor } from '../../shared/site-key';
import { CLAUDE_CODE_OUTDATED } from '../../shared/automation-types';
import { killTree } from '../agy/kill-tree';
import { confirmStartOver, PlainRunFailure, resumeMessage, type EngineHandle, type EngineRun, type RunEngine } from './automation-runner';
import { automationProjectDir, claudeSessionFile, parseRunNote, READ_ONLY_TOOLS, removeClaudeSession, savedClaudeRun, type RunNote } from './automation-sessions';
import { buildJobDecide } from './job-decide';
import { firstMessage, readEnding, runBrief } from './run-brief';
import { wordAsk } from './ask-words';
import { PAGE_READ_TOOL, PAGE_REFUSED, describePages, pageArgAllowed, runPagesFor } from './run-pages';
import { PAGES_MCP_SERVER_ID, PAGES_ROOTS_ENV } from '../claude-code-pages-mcp';

/** The part of a child process this engine uses (so a test can stand in for `claude`). */
export interface ClaudeProcess {
  stdin: { write(text: string): unknown; end(): unknown; on?(event: 'error', fn: (err: Error) => void): unknown };
  stdout: { on(event: 'data', fn: (chunk: Buffer | string) => void): unknown };
  stderr: { on(event: 'data', fn: (chunk: Buffer | string) => void): unknown };
  on(event: 'close', fn: (code: number | null) => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
  kill(): unknown;
}

export interface ClaudeEngineDeps {
  workDirFor: (jobId: string) => string;
  /** `~/.youcoded/automations` — the settings file every run shares lives here. */
  dir: () => string;
  /** The folder of a page, or null when it is gone. */
  pageDir: (pageId: string) => Promise<string | null>;
  /** Write the page-data program somewhere and return its path (claude-code-pages-mcp.ts). */
  pagesProgram: () => Promise<string>;
  /** `~/.claude/projects` — where Claude Code saves a run's session. Injected so tests never touch the real one. */
  projectsDir?: () => string;
  /** The small file that remembers which Claude Code session a run is using (so a restart can resume it). */
  sessionIdFileFor?: (jobId: string, runId: string) => string;
  /** True while the app is closing. WHY: a run whose program ends because the app is quitting was cut off,
   *  not finished: it must keep its saved session and not be recorded as failed, so the next start resumes it. */
  isQuitting?: () => boolean;
  /** Waits (milliseconds) between tries when resuming fails for a reason that is not a missing session (offline,
   *  signed out, rate limited). One more try per entry. Injectable so tests need not wait. Default 5 s, then 30 s. */
  retryDelaysMs?: number[];
  /** Test injection. Production runs the person's `claude`. */
  spawnClaude?: (args: string[], opts: { cwd: string }) => ClaudeProcess;
}

/** The hook that hands every tool call to the app.
 *  WHY `echo` and not a script: it needs nothing installed beside Claude Code itself, and Claude Code runs
 *  hooks through a POSIX shell on every system it supports (Git Bash on Windows). */
const ASK = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'YouCoded decides this.' } });
export const RUN_SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `echo '${ASK}'` }] }] } });

/** Claude Code's names for the tools a run may be given (a subset of native-engine's list: the same idea,
 *  the names Claude Code knows). */
export function claudeToolsFor(job: EngineRun['job']): string[] {
  const names = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'TodoWrite'];
  if (job.unlisted.commands === 'ask' || job.tools.some((t) => t.kind === 'command')) names.push('Bash');
  if (job.unlisted.sites === 'ask' || job.tools.some((t) => t.kind === 'site')) names.push('WebFetch');
  return names;
}

/** The folders a run's file tools may reach besides its work folder. `--restricted` confines them, so each
 *  folder the automation was given must be named; whether a file in it may be read or changed is still
 *  decided step by step. */
function addDirsFor(job: EngineRun['job'], home: string): string[] {
  const out = new Set<string>();
  for (const t of job.tools) {
    if (t.kind !== 'folder' || !t.exact) continue;
    const p = t.exact === '~' ? home : t.exact.startsWith('~/') ? path.join(home, t.exact.slice(2)) : t.exact;
    if (path.isAbsolute(p) && !testCopyFolderRefusal(p)) out.add(path.resolve(p));
  }
  return [...out];
}

/** What job-decide compares: the same subject each tool has in the app's own loop. */
function subjectOf(tool: string, input: Record<string, unknown>): string | undefined {
  const str = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  if (tool === 'Bash') return str('command');
  if (tool === 'Read' || tool === 'Write' || tool === 'Edit') return str('file_path');
  if (tool === 'Glob' || tool === 'Grep') {
    // WHY the pattern is looked at too: Claude Code's Glob accepts a pattern that names its own starting
    // folder ("/home/u/.ssh/*", "~/x/**", "../y"), and with no `path` that would have been judged as the
    // work folder, which is always allowed. The folder such a pattern starts in is what gets judged.
    const pattern = tool === 'Glob' ? str('pattern') : undefined;
    if (pattern && (path.isAbsolute(pattern) || pattern.startsWith('~') || pattern.split(/[\\/]/).includes('..'))) {
      const fixed = pattern.split(/[*?[{]/)[0];
      const folder = fixed.endsWith('/') || fixed.endsWith('\\') ? fixed : path.dirname(fixed);
      // A pattern that names a place of its own starts there; a relative one starts from `path`.
      return path.isAbsolute(folder) || folder.startsWith('~') ? folder : path.join(str('path') ?? '.', folder);
    }
    return str('path') ?? '.';
  }
  if (tool === 'WebFetch') { const url = str('url'); return url ? (siteKeyFor(url) ?? url) : undefined; }
  return undefined;
}

function defaultSpawn(args: string[], opts: { cwd: string }): ClaudeProcess {
  const env = { ...process.env };
  // WHY removed: these tell a `claude` it is running INSIDE another Claude Code session, which changes how
  // it behaves; an automation's run is its own session.
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
  // WHY shell on Windows: there `claude` is a .cmd shim, which only a shell can start.
  if (process.platform !== 'win32') return spawn('claude', args, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as ClaudeProcess;
  const child = spawn('claude', windowsArgs(args), { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: true });
  // WHY the whole tree: kill() would end only the shell, and `claude` under it would carry on.
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, on: child.on.bind(child), kill: () => killTree(child) } as unknown as ClaudeProcess;
}

/** WHY each argument is quoted: through a shell, a folder name with a space or an `&` would otherwise be split or
 *  read as a second command. A quotation mark would end the quoting, and no Windows file name has one, so it is
 *  refused. (Not verified on a Windows machine.) */
export function windowsArgs(args: string[]): string[] {
  if (args.some((a) => a.includes('"'))) throw new Error('A folder or model name in this automation has a quotation mark in it.');
  // WHY the doubling: a backslash just before the closing quote (the folder `C:\`) would swallow that quote.
  return args.map((a) => `"${a.replace(/\\+$/, '$&$&')}"`);
}

/** How many times a run is picked up after the app closed before it is given up on. */
const MAX_RESUMES = 3;
/** What Claude Code prints when the session to resume is gone (as opposed to offline, signed out, rate limited). */
const SESSION_MISSING = /no (conversation|session) found|session .*(not found|does not exist|missing)|could not find .*(conversation|session)/i;

/** An older Claude Code rejects one of the flags that protect a run. It is never run without them. */
const TOO_OLD = /unknown option ['"]?--(restricted|strict-mcp-config|settings|tools|permission-prompts|permission-prompt-tool|append-system-prompt-file)\b/;

export function claudeEngine(deps: ClaudeEngineDeps): RunEngine {
  const spawnClaude = deps.spawnClaude ?? defaultSpawn;
  return (run: EngineRun): EngineHandle => {
    let proc: ClaudeProcess | undefined;
    let stopped = false;

    const done = (async (): Promise<{ summary: string; news?: boolean; startedOver?: boolean }> => {
      const on = run.job.runsOn;
      if (!on || on.runtime !== 'claude') throw new Error('No model is chosen for this automation.');
      const workDir = deps.workDirFor(run.job.id);
      await fs.mkdir(workDir, { recursive: true });
      const settingsFile = path.join(deps.dir(), 'claude-run-settings.json');
      await fs.mkdir(deps.dir(), { recursive: true });
      await fs.writeFile(settingsFile, RUN_SETTINGS);
      // WHY a file and not an argument: the rules run to many lines, and on Windows the program is started
      // through a shell, where a long quoted argument is easy to break.
      // The pages it is linked to. The same page-data program a chat gets is started by Claude Code with
      // only those pages' folders (run-pages.ts); every call's `page` is checked in permission() below.
      const pages = await runPagesFor(run.job, deps.pageDir);
      const briefFile = path.join(deps.dir(), 'work', `${run.job.id}.brief.txt`);
      await fs.writeFile(briefFile, runBrief(run.job, describePages(pages)));
      let mcpFile: string | undefined;
      if (pages.pages.length > 0) {
        mcpFile = path.join(deps.dir(), 'work', `${run.job.id}.mcp.json`);
        // WHY the app's own program as `node`: nothing else needs to be installed for the page tools to run.
        await fs.writeFile(mcpFile, JSON.stringify({ mcpServers: { [PAGES_MCP_SERVER_ID]: {
          type: 'stdio', command: process.execPath, args: [await deps.pagesProgram()],
          env: { [PAGES_ROOTS_ENV]: JSON.stringify(pages.roots), ELECTRON_RUN_AS_NODE: '1' },
        } } }));
      }

      const home = os.homedir();
      const projectsDir = (deps.projectsDir ?? (() => path.join(home, '.claude', 'projects')))();
      const idFile = (deps.sessionIdFileFor ?? ((j, r) => path.join(deps.dir(), 'runs', j, `${r}.claude-session`)))(run.job.id, run.runId);
      // The steps this app has answered "yes" to (one tool-call id per line). WHY: a step that was still waiting
      // for the person's OK when the app closed never ran, so it must not be reported as "may have already run".
      const allowedFile = `${idFile}.allowed`;
      /** Write into the run's folder only while its automation still exists: a run that ends after its
       *  automation was deleted must not bring the (empty) folder back. */
      const whileAlive = async (write: () => Promise<unknown>): Promise<void> => {
        if (!run.current()) return;
        try { await fs.mkdir(path.dirname(idFile), { recursive: true }); await write(); } catch { /* benign: without the note this run simply starts over after a restart */ }
      };
      const baseArgs = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--restricted', '--strict-mcp-config', '--settings', settingsFile,
        '--tools', ...claudeToolsFor(run.job),
        '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
      ];
      const tailArgs = ['--model', on.modelId, '--append-system-prompt-file', briefFile];
      const dirs = addDirsFor(run.job, home);
      if (dirs.length) tailArgs.push('--add-dir', ...dirs);
      if (mcpFile) tailArgs.push('--mcp-config', mcpFile);

      // A picked-up run: the session Claude Code saved for it, when there is one with something to continue.
      let note: RunNote | null = null;
      let sessionId = '';
      let saved: Awaited<ReturnType<typeof savedClaudeRun>> = null;
      if (run.resume) {
        note = parseRunNote(await fs.readFile(idFile, 'utf8').catch(() => '')); // benign: no note = nothing saved
        sessionId = note?.id ?? '';
        // WHY a cap: an app that crashes as soon as it starts would otherwise pick the same run up forever.
        // The wording is the run list's existing one for a program that stopped early.
        if ((note?.resumes ?? 0) >= MAX_RESUMES) {
          await removeSession();
          throw new Error('Claude Code stopped before finishing (code unknown).');
        }
        const file = sessionId ? claudeSessionFile(projectsDir, workDir, sessionId) : null;
        saved = file ? await savedClaudeRun(file, note?.afterRow ?? 0) : null;
      }
      /** Delete this run's saved session and its notes. */
      async function removeSession(): Promise<void> {
        const file = sessionId ? claudeSessionFile(projectsDir, workDir, sessionId) : null;
        // WHY a copy first: the session is deleted so a run never shows as a chat, but the run list still opens it.
        if (file) await whileAlive(() => fs.copyFile(file, idFile.replace(/\.claude-session$/, '.claude.jsonl')));
        if (sessionId) await removeClaudeSession(projectsDir, workDir, sessionId);
        await fs.rm(idFile, { force: true }).catch(() => {}); // benign: already gone
        await fs.rm(allowedFile, { force: true }).catch(() => {}); // benign: already gone
      }
      /** A brand-new session for a run that starts (or starts over): its id is written down BEFORE Claude Code
       *  starts, so a restart at any moment later can find the session. */
      const freshSession = async (): Promise<string[]> => {
        if (sessionId) await removeClaudeSession(projectsDir, workDir, sessionId); // the abandoned one goes
        // WHY the safety net: a session is saved only where every chat list is known to skip it (the work folder
        // sits under .youcoded/automations/work). Anywhere else it would show up as a chat, so nothing is saved
        // and the run simply starts over after a restart, as it did before.
        if (!automationProjectDir(projectsDir, workDir)) { sessionId = ''; return [...baseArgs, '--no-session-persistence', ...tailArgs]; }
        sessionId = randomUUID();
        const fresh: RunNote = { id: sessionId, resumes: note?.resumes ?? 0, afterRow: 0 };
        await whileAlive(async () => { await fs.writeFile(idFile, JSON.stringify(fresh)); await fs.writeFile(allowedFile, ''); });
        return [...baseArgs, '--session-id', sessionId, ...tailArgs];
      };

      let startedOver = false;
      let firstText: string;
      let args: string[];
      if (saved) {
        // Which cut-off steps to ask about. WHY not all: a step that only reads (Read, Glob, Grep, a to-do list,
        // a page's information) changes nothing, so it just runs again; and a step this app never said "yes"
        // to was still waiting for an OK and never ran. When the app's own record of its "yes" answers is
        // missing or unreliable, every changing step is asked about (never a silent skip).
        const allowedText = await fs.readFile(allowedFile, 'utf8').catch(() => null); // benign: no file = unknown
        const lines = allowedText === null ? null : allowedText.split('\n').filter(Boolean);
        const known = lines !== null && !lines.includes('?');
        const ask = saved.cutOff.filter((c) => !READ_ONLY_TOOLS.has(c.tool) && c.tool !== `mcp__${PAGES_MCP_SERVER_ID}__${PAGE_READ_TOOL}` && (!known || lines!.includes(c.id)));
        // WHY the same question and words as the app's own models (resumeMessage): a step that was cut off may
        // already have run (a mail sent), so the person decides whether it runs again.
        firstText = await resumeMessage(run, ask.map((c) => wordAsk(c.tool, c.input)));
        args = [...baseArgs, '--resume', sessionId, ...tailArgs];
        // Our own marker: steps cut off BEFORE this point are settled now and never asked about again.
        const marked: RunNote = { id: sessionId, resumes: (note?.resumes ?? 0) + 1, afterRow: saved.rows };
        await whileAlive(() => fs.writeFile(idFile, JSON.stringify(marked)));
      } else {
        // Nothing to continue from: starting over could repeat steps, so the person is asked first.
        if (run.resume) { await confirmStartOver(run); startedOver = true; }
        firstText = firstMessage(run.instruction, run.eventData);
        args = await freshSession();
      }
      if (stopped) { await removeSession(); throw new Error('stopped'); }

      /** One start of `claude`. Settles when it ends; `progressed` = it got far enough to say anything, which
       *  tells a session that could not be resumed apart from a run that failed on its own. */
      const attempt = (argv: string[], text: string): Promise<{ result?: { ok: boolean; text: string }; progressed: boolean; errors: string; code: number | null }> => {
        const child = spawnClaude(argv, { cwd: workDir });
        proc = child;
        // WHY: a write to a program that has just ended raises 'error' on the pipe; unheard, that is an uncaught
        // exception in the app. The run's end is reported by 'close'.
        child.stdin.on?.('error', () => {});

        const decide = buildJobDecide({ rules: run.current, workDir, home });
        /** Requests Claude Code took back before they were answered: a late answer to one is not sent. */
        const cancelled = new Set<string>();
        const reply = (requestId: string, response: Record<string, unknown>): void => {
          if (cancelled.has(requestId)) return;
          // WHY: a stopped run does nothing more, however the automation's list reads (the program may outlive the
          // kill for a moment, and on Windows did).
          if (stopped && response.behavior === 'allow') response = { behavior: 'deny', message: 'This run has been stopped.' };
          try { child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`); }
          catch { /* benign: the process ended while the person was deciding */ }
        };
        /** One permission question from Claude Code. Every tool call arrives here (see the header). */
        const permission = async (requestId: string, tool: string, input: Record<string, unknown>, toolUseId?: string): Promise<void> => {
          // A page tool: only for a page this automation is linked to, whatever else it is allowed.
          if (tool.startsWith(`mcp__${PAGES_MCP_SERVER_ID}__`) && !pageArgAllowed(pages, input.page)) {
            reply(requestId, { behavior: 'deny', message: PAGE_REFUSED });
            return;
          }
          const d = await decide(tool, subjectOf(tool, input));
          // WHY written BEFORE the answer: the step can only run after this "yes", so a restart can tell a step
          // that was allowed (and may have run) from one that never got its OK.
          const allowed = async (): Promise<void> => { if (sessionId) await whileAlive(() => fs.appendFile(allowedFile, `${toolUseId ?? '?'}\n`)); };
          if (d.action === 'allow') { await allowed(); reply(requestId, { behavior: 'allow', updatedInput: input }); return; }
          if (d.action === 'deny') { reply(requestId, { behavior: 'deny', message: d.message ?? 'This automation is not allowed to do that.' }); return; }
          const a = await run.ask({ ...wordAsk(tool, input), ...(d.toolId ? { toolId: d.toolId } : {}) });
          if (a.allow) await allowed();
          reply(requestId, a.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: a.note || 'The person said no. Carry on without it.' });
        };

        return new Promise((resolve, reject) => {
          let buffer = '';
          let errors = '';
          let progressed = false;
          let result: { ok: boolean; text: string } | undefined;
          const counted = new Set<string>();
          child.stdout.on('data', (chunk) => {
            buffer += String(chunk);
            let at: number;
            while ((at = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, at).trim();
              buffer = buffer.slice(at + 1);
              if (!line) continue;
              let m: Record<string, any>;
              try { m = JSON.parse(line) as Record<string, any>; } catch { continue; }
              if (m.type === 'control_request' || m.type === 'assistant' || m.type === 'result') progressed = true;
              if (m.type === 'control_request' && m.request?.subtype === 'can_use_tool' && typeof m.request_id === 'string') {
                // A failure to decide is a refusal, never a silent yes.
                void permission(m.request_id, String(m.request.tool_name ?? ''), (m.request.input ?? {}) as Record<string, unknown>, typeof m.request.tool_use_id === 'string' ? m.request.tool_use_id : undefined)
                  .catch(() => reply(m.request_id as string, { behavior: 'deny', message: 'This step could not be checked, so it was refused.' }));
              } else if (m.type === 'control_request' && typeof m.request_id === 'string') {
                // Any other kind of request: say plainly that it is not supported, so Claude Code does not wait
                // forever for an answer that will never come.
                try { child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Not supported in an automation run.' } })}\n`); } catch { /* benign: ended */ }
              } else if (m.type === 'control_cancel_request' && typeof m.request_id === 'string') {
                cancelled.add(m.request_id);
              } else if (m.type === 'assistant' && m.message?.usage && !counted.has(String(m.message.id ?? ''))) {
                // One reply can arrive in several lines carrying the same count: each reply is counted once.
                if (m.message.id) counted.add(String(m.message.id));
                const u = m.message.usage as { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number };
                // A plan, not a bill: tokens only (plan decision 8). Text read back from the cache is left out; it
                // would count the same words again on every step.
                void run.spent(0, (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
              } else if (m.type === 'result') {
                result = { ok: m.is_error !== true && m.subtype === 'success', text: typeof m.result === 'string' ? m.result : '' };
                // The one message has been answered: closing stdin lets the program end by itself.
                try { child.stdin.end(); } catch { /* benign: already closed */ }
              }
            }
          });
          child.stderr.on('data', (chunk) => { if (errors.length < 2000) errors += String(chunk); });
          child.on('error', (err) => reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'Claude Code is not installed on this computer.' : err.message)));
          child.on('close', (code) => resolve({ ...(result ? { result } : {}), progressed, errors, code }));
          try { child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`); }
          catch (err) { reject(err instanceof Error ? err : new Error(String(err))); }
        });
      };

      // A program that could not even start (Claude Code not installed) ends the run while the app is open, so
      // its session goes too.
      const attemptOrClean = async (argv: string[], text: string): ReturnType<typeof attempt> => {
        try { return await attempt(argv, text); } catch (err) { await removeSession(); throw err; }
      };
      let ended = await attemptOrClean(args, firstText);
      // A saved session that Claude Code could not resume. Only when it says the session is MISSING does the run
      // start over (after asking), exactly as when nothing was saved; the run list then says "Started over".
      // Any other failure to resume (offline, signed out, rate limited) is not a reason to repeat steps: the
      // resume is tried again in place after a short wait (the run stays "running"), up to the 3-try cap. If the
      // last try also fails the run fails with Claude Code's own words and its session is deleted like any other
      // failed run's: nothing is kept for a run recorded as failed.
      if (saved && !ended.result && !ended.progressed && !stopped && !TOO_OLD.test(ended.errors)) {
        if (SESSION_MISSING.test(ended.errors)) {
          await confirmStartOver(run);
          if (stopped) throw new Error('stopped');
          startedOver = true;
          const fresh = await freshSession();
          // Stopped while the new session was being set up: there was no program yet for stop() to end.
          if (stopped) { await removeSession(); throw new Error('stopped'); }
          ended = await attemptOrClean(fresh, firstMessage(run.instruction, run.eventData));
        } else {
          for (const wait of deps.retryDelaysMs ?? [5_000, 30_000]) {
            if (stopped || deps.isQuitting?.() === true) break;
            await new Promise<void>((r) => { const t = setTimeout(r, wait); (t as { unref?: () => void }).unref?.(); });
            if (stopped || deps.isQuitting?.() === true) break;
            ended = await attemptOrClean(args, firstText);
            if (ended.result || ended.progressed) break;
          }
        }
      }
      // WHY the session is deleted at once when the run ends while the app is open (finished, failed or stopped):
      // nothing will ever resume it. Only a run cut off by the app CLOSING keeps it, since that is what the next
      // start resumes from.
      const cutOffByQuit = !ended.result && !stopped && deps.isQuitting?.() === true;
      if (!cutOffByQuit) await removeSession();
      if (ended.result?.ok) return { ...readEnding(ended.result.text), ...(startedOver ? { startedOver: true } : {}) };
      if (ended.result) throw new Error(ended.result.text || 'Claude Code ended the run with an error.');
      if (TOO_OLD.test(ended.errors)) throw new PlainRunFailure(CLAUDE_CODE_OUTDATED);
      // Never an invented cause: what Claude Code itself printed, or only the fact that it stopped.
      throw new Error(ended.errors.trim().split('\n').slice(-1)[0] || `Claude Code stopped before finishing (code ${ended.code ?? 'unknown'}).`);
    })();

    return {
      done,
      stop: () => { stopped = true; try { proc?.kill(); } catch { /* benign: already ended */ } },
    };
  };
}
