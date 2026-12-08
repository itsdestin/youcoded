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
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { siteKeyFor } from '../../shared/site-key';
import { confirmStartOver, resumeMessage, type EngineHandle, type EngineRun, type RunEngine } from './automation-runner';
import { automationProjectDir, isSessionId, removeClaudeSession, savedClaudeRun, claudeSessionFile } from './automation-sessions';
import { buildJobDecide } from './job-decide';
import { firstMessage, readEnding, runBrief } from './run-brief';
import { PAGE_CHANGE_TOOL, PAGE_READ_TOOL, PAGE_REFUSED, describePages, pageArgAllowed, runPagesFor } from './run-pages';
import { PAGES_MCP_SERVER_ID, PAGES_ROOTS_ENV } from '../claude-code-pages-mcp';

/** The part of a child process this engine uses (so a test can stand in for `claude`). */
export interface ClaudeProcess {
  stdin: { write(text: string): unknown; end(): unknown };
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
    if (path.isAbsolute(p)) out.add(path.resolve(p));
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

function wordAsk(tool: string, input: Record<string, unknown>): { action: string; detail?: string } {
  const str = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  // The two page tools (plain ifs: their names are built from the page program's id).
  if (tool === `mcp__${PAGES_MCP_SERVER_ID}__${PAGE_READ_TOOL}`) return { action: 'Read a page’s information', detail: str('page') };
  if (tool === `mcp__${PAGES_MCP_SERVER_ID}__${PAGE_CHANGE_TOOL}`) return { action: 'Change a page’s information', detail: str('page') };
  switch (tool) {
    case 'Bash': return { action: 'Run a command', detail: str('command') };
    case 'Write': return { action: 'Write a file', detail: str('file_path') };
    case 'Edit': return { action: 'Change a file', detail: str('file_path') };
    case 'Read': return { action: 'Read a file', detail: str('file_path') };
    case 'Glob': case 'Grep': return { action: 'Look through a folder', detail: str('path') };
    case 'WebFetch': return { action: 'Visit a website', detail: str('url') };
    default: return { action: `Use ${tool}` };
  }
}

function defaultSpawn(args: string[], opts: { cwd: string }): ClaudeProcess {
  const env = { ...process.env };
  // WHY removed: these tell a `claude` it is running INSIDE another Claude Code session, which changes how
  // it behaves; an automation's run is its own session.
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
  // WHY shell on Windows: there `claude` is a .cmd shim, which only a shell can start.
  if (process.platform !== 'win32') return spawn('claude', args, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as ClaudeProcess;
  // WHY each argument is quoted here: through a shell, a folder name with a space or an `&` would otherwise
  // be split or read as a second command. (Not verified on a Windows machine.)
  const quoted = args.map((a) => `"${a.replace(/"/g, '\\"')}"`);
  return spawn('claude', quoted, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: true }) as unknown as ClaudeProcess;
}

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
      await fs.mkdir(path.dirname(idFile), { recursive: true });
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
      let sessionId = '';
      let saved: Awaited<ReturnType<typeof savedClaudeRun>> = null;
      if (run.resume) {
        sessionId = (await fs.readFile(idFile, 'utf8').catch(() => '')).trim(); // benign: no note = nothing saved
        const file = isSessionId(sessionId) ? claudeSessionFile(projectsDir, workDir, sessionId) : null;
        saved = file ? await savedClaudeRun(file) : null;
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
        await fs.writeFile(idFile, sessionId);
        return [...baseArgs, '--session-id', sessionId, ...tailArgs];
      };

      let startedOver = false;
      let firstText: string;
      let args: string[];
      if (saved) {
        // WHY the same question and words as the app's own models (resumeMessage): a step that was cut off may
        // already have run (a mail sent), so the person decides whether it runs again.
        firstText = await resumeMessage(run, saved.cutOff.map((c) => wordAsk(c.tool, c.input)));
        args = [...baseArgs, '--resume', sessionId, ...tailArgs];
      } else {
        // Nothing to continue from: starting over could repeat steps, so the person is asked first.
        if (run.resume) { await confirmStartOver(run); startedOver = true; }
        firstText = firstMessage(run.instruction, run.eventData);
        args = await freshSession();
      }
      if (stopped) throw new Error('stopped');

      /** One start of `claude`. Settles when it ends; `progressed` = it got far enough to say anything, which
       *  tells a session that could not be resumed apart from a run that failed on its own. */
      const attempt = (argv: string[], text: string): Promise<{ result?: { ok: boolean; text: string }; progressed: boolean; errors: string; code: number | null }> => {
        const child = spawnClaude(argv, { cwd: workDir });
        proc = child;

        const decide = buildJobDecide({ rules: run.current, workDir, home });
        /** Requests Claude Code took back before they were answered: a late answer to one is not sent. */
        const cancelled = new Set<string>();
        const reply = (requestId: string, response: Record<string, unknown>): void => {
          if (cancelled.has(requestId)) return;
          try { child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`); }
          catch { /* benign: the process ended while the person was deciding */ }
        };
        /** One permission question from Claude Code. Every tool call arrives here (see the header). */
        const permission = async (requestId: string, tool: string, input: Record<string, unknown>): Promise<void> => {
          // A page tool: only for a page this automation is linked to, whatever else it is allowed.
          if (tool.startsWith(`mcp__${PAGES_MCP_SERVER_ID}__`) && !pageArgAllowed(pages, input.page)) {
            reply(requestId, { behavior: 'deny', message: PAGE_REFUSED });
            return;
          }
          const d = await decide(tool, subjectOf(tool, input));
          if (d.action === 'allow') { reply(requestId, { behavior: 'allow', updatedInput: input }); return; }
          if (d.action === 'deny') { reply(requestId, { behavior: 'deny', message: d.message ?? 'This automation is not allowed to do that.' }); return; }
          const a = await run.ask({ ...wordAsk(tool, input), ...(d.toolId ? { toolId: d.toolId } : {}) });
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
                void permission(m.request_id, String(m.request.tool_name ?? ''), (m.request.input ?? {}) as Record<string, unknown>)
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

      let ended = await attempt(args, firstText);
      // A saved session that Claude Code could not resume (it said nothing before ending): start over, after
      // asking, exactly as when nothing was saved. The run list then says "Started over".
      if (saved && !ended.result && !ended.progressed && !stopped) {
        await confirmStartOver(run);
        if (stopped) throw new Error('stopped');
        startedOver = true;
        ended = await attempt(await freshSession(), firstMessage(run.instruction, run.eventData));
      }
      // WHY the session is deleted only when the run reached an ending (or was stopped): a run whose program
      // died with the app must keep it, since that is what the next start resumes from.
      if (ended.result || stopped) { await removeClaudeSession(projectsDir, workDir, sessionId); await fs.rm(idFile, { force: true }).catch(() => {}); } // benign: a file already gone
      if (ended.result?.ok) return { ...readEnding(ended.result.text), ...(startedOver ? { startedOver: true } : {}) };
      if (ended.result) throw new Error(ended.result.text || 'Claude Code ended the run with an error.');
      // Never an invented cause: what Claude Code itself printed, or only the fact that it stopped.
      throw new Error(ended.errors.trim().split('\n').slice(-1)[0] || `Claude Code stopped before finishing (code ${ended.code ?? 'unknown'}).`);
    })();

    return {
      done,
      stop: () => { stopped = true; try { proc?.kill(); } catch { /* benign: already ended */ } },
    };
  };
}
