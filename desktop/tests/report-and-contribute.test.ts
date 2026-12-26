// The in-app Development tools: reporting a bug / asking for a feature, and setting up
// (or reusing) a development workspace. Real fs in a temp HOME; only the outside world
// (child processes, the network, GitHub, Electron) is faked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';

type Plan = { code?: number; stdout?: string; stderr?: string; error?: Error; stdinError?: Error; hang?: boolean };
const h = vi.hoisted(() => ({
  spawns: [] as Array<{ argv: string[]; cmd: string; cwd?: string; stdin: string }>,
  plan: (_argv: string[]): any => ({}),
  exec: (_argv: string[]): any => ({ out: '' }),
  net: (_url: string): number => 200,
  // The tools a Windows computer may lack: each setup test says what is there.
  tools: { git: true, gitInstall: { success: true } as { success: boolean; error?: string }, installs: 0, node: null as string | null, shell: { cmd: '/bin/bash', args: ['-c'], label: 'bash' } },
}));

// WHY: on Windows `which` resolves "git" to "…\\git.EXE"; the fake reports the plain program name on every platform.
const programName = (cmd: string) => path.basename(cmd).replace(/\.(exe|cmd|bat)$/i, '');

vi.mock('electron', () => ({ app: { getVersion: () => '2.3.2' } }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectGit: async () => ({ installed: h.tools.git }),
  installGit: async () => { h.tools.installs++; return h.tools.gitInstall; },
  nodeRefusal: async () => h.tools.node,
}));
vi.mock('../src/main/harness/tools/bash', () => ({ detectShell: () => h.tools.shell, getShell: () => h.tools.shell }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: any) => {
      const rec = { argv: [programName(cmd), ...args], cmd, cwd: opts?.cwd, stdin: '' };
      h.spawns.push(rec);
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      // WHY it records 'error' listeners: a real stdin reports a broken pipe (EPIPE) later, as an event, and the app must listen.
      const stdinHandlers: Record<string, (e: Error) => void> = {};
      child.stdin = { write: (s: string) => { rec.stdin += s; }, end: () => {}, on: (ev: string, cb: (e: Error) => void) => { stdinHandlers[ev] = cb; } };
      const p: Plan = h.plan(rec.argv);
      if (p.hang) return child;
      setTimeout(() => {
        if (p.error) { child.emit('error', p.error); return; }
        if (p.stdinError) { stdinHandlers['error']?.(p.stdinError); return; }
        if (p.stdout) child.stdout.emit('data', Buffer.from(p.stdout));
        if (p.stderr) child.stderr.emit('data', Buffer.from(p.stderr));
        // A real clone creates the directory it was told to write.
        if (!p.code && rec.argv.includes('clone')) fs.mkdirSync(args[args.length - 1], { recursive: true });
        child.emit('close', p.code ?? 0);
      }, 0);
      return child;
    },
    execFile: (cmd: string, args: string[], _o: any, cb: any) => {
      const r = h.exec([programName(cmd), ...args]);
      setTimeout(() => (r.err ? cb(new Error(r.err), '', '') : cb(null, r.out ?? '', '')), 0);
      return {} as any;
    },
  };
});
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const request = (url: string, _o: any, cb: any) => {
    const req: any = { on: () => req, destroy: () => {}, end: () => setTimeout(() => cb({ statusCode: h.net(String(url)), resume: () => {} }), 0) };
    return req;
  };
  return { ...actual, request, default: { ...actual, request } };
});

let home: string;
let saved: Record<string, string | undefined>;
let T: typeof import('../src/main/dev-tools');
let setGithubClient: (c: any) => void;

beforeEach(async () => {
  h.spawns.length = 0;
  h.plan = () => ({});
  h.exec = (argv) => (argv[1] === 'auth' ? { err: 'not signed in' } : { out: `${argv[0]} version 1.0\n` });
  h.net = () => 200;
  Object.assign(h.tools, { git: true, gitInstall: { success: true }, installs: 0, node: null, shell: { cmd: '/bin/bash', args: ['-c'], label: 'bash' } });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-devtools-'));
  // WHY both: os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  T = await import('../src/main/dev-tools');
  setGithubClient = (await import('../src/main/github-client')).setGithubClient;
});
afterEach(() => {
  setGithubClient(null);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

// A fake GitHub connection that records what was sent.
function fakeGithub(o: { token?: string | null; status?: number; message?: string; throws?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  setGithubClient({
    getToken: async () => (o.token === null ? null : { token: 'gho_x', source: 'app' }),
    api: async (method: string, p: string, body: any) => {
      calls.push({ method, path: p, body });
      if (o.throws) throw new Error('boom');
      return { status: o.status ?? 201, json: o.status && o.status !== 201 ? { message: o.message } : { html_url: 'https://github.com/itsdestin/youcoded/issues/42' } };
    },
  });
  return calls;
}

describe('reporting a bug or asking for a feature', () => {
  it('a bug report flows from the log, through the assistant summary, to a filed ticket with no secrets', async () => {
    const logPath = path.join(home, '.claude', 'desktop.log');
    expect(await T.readLogTail(50)).toBe(''); // a fresh install has no log yet
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
    lines[499] = `opened ${home}/projects/foo token=${'ghp_'}${'abcdefghij'}1234567890XYZ`;
    fs.writeFileSync(logPath, lines.join('\n'));
    const tail = await T.readLogTail(50);
    expect(tail.split('\n')).toHaveLength(50);
    expect(tail).toContain('~/projects/foo');
    expect(tail).toContain('[REDACTED-GH-TOKEN]');
    expect(tail).not.toContain('ghp_');
    expect(tail).not.toContain(home);

    h.plan = () => ({ stdout: JSON.stringify({ title: 'App crashes', summary: 'It crashes on start.', flagged_strings: ['/x/secret'] }) });
    const s = await T.summarizeIssue({ kind: 'bug', description: 'I clicked the icon', log: tail });
    expect(s).toMatchObject({ title: 'App crashes', assisted: true, flagged_strings: ['/x/secret'] });
    // The prompt travels on stdin (Windows argument-length cap), never as an argument.
    expect(h.spawns[0].argv).toEqual(['claude', '-p']);
    expect(h.spawns[0].stdin).toContain('I clicked the icon');
    expect(h.spawns[0].stdin).toContain('[REDACTED-GH-TOKEN]');

    const calls = fakeGithub();
    const out = await T.submitIssue({ kind: 'bug', title: s.title, summary: s.summary, description: 'I clicked the icon', log: tail, label: 'bug' });
    expect(out).toEqual({ ok: true, url: 'https://github.com/itsdestin/youcoded/issues/42' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/repos/itsdestin/youcoded/issues' });
    // The labels must exist on itsdestin/youcoded (ipc-bridge rule).
    expect(calls[0].body.labels).toEqual(['bug', 'youcoded-app:reported']);
    const body = String(calls[0].body.body);
    for (const part of ['It crashes on start.', 'I clicked the icon', tail]) expect(body).toContain(part);
    // The app version and OS come from the main process, never from the renderer's userAgent.
    expect(body).toContain('2.3.2');
    expect(body).toContain(process.platform);
    expect(body).not.toMatch(/navigator|ghp_/);
  });

  it('a feature request never sends the log to the assistant or into the ticket', async () => {
    h.plan = () => ({ stdout: JSON.stringify({ title: 't', summary: 's', flagged_strings: [] }) });
    await T.summarizeIssue({ kind: 'feature', description: 'I want X', log: 'LOG-MARKER' });
    expect(h.spawns[0].stdin).toContain('I want X');
    expect(h.spawns[0].stdin).not.toContain('LOG-MARKER');
    const calls = fakeGithub();
    await T.submitIssue({ kind: 'feature', title: 't', description: 'I want X', log: 'LOG-MARKER', label: 'enhancement' });
    expect(calls[0].body.labels).toEqual(['enhancement', 'youcoded-app:reported']);
    expect(String(calls[0].body.body)).not.toMatch(/LOG-MARKER|<details>/);
    expect(String(calls[0].body.body)).toContain('desktop'); // the environment line names the platform
  });

  it.each([
    ['the assistant program is missing', { error: new Error('spawn claude ENOENT') }],
    ['the assistant closes its input before reading the report', { stdinError: new Error('write EPIPE') }],
    ['the assistant exits with a failure', { code: 1, stderr: 'not authenticated' }],
    ['the assistant replies with something unreadable', { stdout: 'sorry, no JSON here' }],
  ] as Array<[string, Plan]>)('when %s the person keeps their own words and is told nothing was rewritten', async (_n, plan) => {
    h.plan = () => plan;
    const description = 'it broke '.repeat(20);
    const s = await T.summarizeIssue({ kind: 'bug', description });
    expect(s).toMatchObject({ assisted: false, title: description.slice(0, 80), summary: description, flagged_strings: [] });
    expect(s.unavailable).toBeTruthy();
  });

  // ChatGPT, OpenRouter and local-model users have no Claude Code: their own model does the rewrite.
  it('rewrites with the person\'s own model when Claude Code is missing or fails', async () => {
    for (const plan of [{ error: new Error('spawn claude ENOENT') }, { code: 1 }] as Plan[]) {
      h.plan = () => plan;
      const ownModel = vi.fn(async (_prompt: string) => '```json\n{"title":"Tidy title","summary":"Tidy words","flagged_strings":[]}\n```');
      const out = await T.summarizeIssue({ kind: 'bug', description: 'something' }, ownModel);
      expect(out).toMatchObject({ assisted: true, title: 'Tidy title', summary: 'Tidy words' });
      expect(ownModel.mock.calls[0][0]).toContain('something');
    }
  });

  it('says plainly that nothing rewrote it, never the command or its output', async () => {
    const failing = vi.fn(async () => { throw new Error('401 Incorrect API key sk-abc'); });
    for (const ownModel of [undefined, vi.fn(async () => null), failing]) {
      h.plan = () => ({ code: 1, stderr: 'not authenticated' });
      const out = await T.summarizeIssue({ kind: 'bug', description: 'something' }, ownModel);
      expect(out.assisted).toBe(false);
      expect(out.unavailable).toBeTruthy();
      expect(out.unavailable).not.toMatch(/claude -p|code 1|sk-abc|authenticated/);
    }
  });

  // The ticket goes no further than the person's chosen default when Claude Code is there but fails.
  it('asks only the default model when Claude Code fails, and any own model when it is missing', async () => {
    const ownModel = vi.fn(async (_prompt: string, _onlyDefault: boolean) => null);
    h.plan = () => ({ code: 1 });
    await T.summarizeIssue({ kind: 'bug', description: 'something' }, ownModel);
    expect(ownModel.mock.calls[0][1]).toBe(true);
    h.plan = () => ({ error: new Error('spawn claude ENOENT') });
    await T.summarizeIssue({ kind: 'bug', description: 'something' }, ownModel);
    expect(ownModel.mock.calls[1][1]).toBe(false);
  });

  it('tolerates a reply wrapped in code fences', async () => {
    h.plan = () => ({ stdout: '```json\n{"title":"T","summary":"S"}\n```' });
    expect(await T.summarizeIssue({ kind: 'bug', description: 'd' })).toMatchObject({ title: 'T', summary: 'S', flagged_strings: [], assisted: true });
  });

  it.each([
    ['no GitHub sign-in', { token: null }, {}],
    ['a rejected sign-in (401)', { status: 401 }, {}],
    ['a forbidden sign-in (403)', { status: 403 }, {}],
    ['the attachment route', {}, { browserOnly: true }],
  ])('%s finishes the ticket in the browser, not as an error', async (_n, gh, extra) => {
    const calls = fakeGithub(gh as any);
    const r: any = await T.submitIssue({ kind: 'bug', title: 't', description: 'd', label: 'bug', ...extra });
    expect(r).toMatchObject({ ok: false, needsBrowser: true, truncated: false });
    expect(r.fallbackUrl).toContain('https://github.com/itsdestin/youcoded/issues/new');
    expect(r.fallbackUrl).toContain('labels=bug');
    // The attachment route must create nothing before the person has attached their file.
    if ((extra as any).browserOnly) expect(calls).toHaveLength(0);
  });

  it('with no GitHub connection registered at all it still offers the browser', async () => {
    setGithubClient(null);
    expect(await T.submitIssue({ kind: 'feature', title: 't', description: 'd', label: 'enhancement' }))
      .toMatchObject({ ok: false, needsBrowser: true });
  });

  it('a real GitHub refusal or network failure is reported with its own reason and keeps the browser fallback', async () => {
    fakeGithub({ status: 422, message: 'Validation Failed' });
    const refused: any = await T.submitIssue({ kind: 'bug', title: 't', description: 'd', label: 'bug' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/422/);
    expect(refused.error).toContain('Validation Failed');
    expect(refused.fallbackUrl).toContain('labels=bug');
    fakeGithub({ throws: true });
    const down: any = await T.submitIssue({ kind: 'feature', title: 't', description: 'd', label: 'enhancement' });
    expect(down).toMatchObject({ ok: false, error: 'boom' });
    expect(down.fallbackUrl).toContain('labels=enhancement');
  });

  it('a very long report still fits the browser link and says what was cut', async () => {
    fakeGithub({ token: null });
    const r: any = await T.submitIssue({ kind: 'bug', title: 't', description: 'x'.repeat(20_000), log: 'y'.repeat(20_000), label: 'bug' });
    expect(r.truncated).toBe(true);
    expect(r.fallbackUrl.length).toBeLessThan(8000);
  });

  it('the browser link carries title, body and label intact, and caps even a huge title', () => {
    const url = T.buildPrefillUrl({ title: 'Crash & burn', body: 'Line 1\nLine 2 "quoted" & more', label: 'enhancement' });
    expect(url.startsWith('https://github.com/itsdestin/youcoded/issues/new?')).toBe(true);
    const p = new URL(url).searchParams;
    expect([p.get('title'), p.get('body'), p.get('labels')]).toEqual(['Crash & burn', 'Line 1\nLine 2 "quoted" & more', 'enhancement']);
    const huge = T.buildPrefillUrl({ title: 'x'.repeat(10_000), body: 'short', label: 'bug' });
    expect(huge.length).toBeLessThan(8000);
    expect(new URL(huge).searchParams.get('title')).toMatch(/^x{200}…$/);
  });

  it.each([
    // WHY the split strings: made-up values, joined at run time so the secrets
    // scanner does not mistake them for real keys.
    ['OpenAI', 'key=sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4', 'API-KEY'],
    ['OpenAI project', 'key=sk-proj-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6', 'API-KEY'],
    ['OpenRouter', 'OPENROUTER=sk-or-' + 'v1-abcdef0123456789abcdef0123456789', 'OPENROUTER-KEY'],
    ['Google', 'k=AIza' + 'SyA1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7', 'GOOGLE-KEY'],
    ['Slack bot', 'SLACK=xoxb-' + '1234567890-abcdefghijkl', 'SLACK-TOKEN'],
    ['Slack app', 'SLACK=xapp-' + '1234567890-abcdefghijkl', 'SLACK-TOKEN'],
    ['AWS', 'AWS_ACCESS_KEY_ID=AKIA' + 'ABCDEFGHIJKLMNOP', 'AWS-KEY'],
    ['Plaid', 'token access-sandbox-' + '8ab976e6-64bc-4b38-98f7-731e7a349970', 'PLAID-TOKEN'],
    ['JWT', 'jwt eyJ' + 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-xyz', 'JWT'],
    ['fine-grained GitHub', 'github_pat_' + '11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789', 'GH-TOKEN'],
    ['GitHub gho', 'token=gho_' + 'abcdefghij1234567890XYZ', 'GH-TOKEN'],
    ['GitHub ghs', 'token=ghs_' + 'abcdefghij1234567890XYZ', 'GH-TOKEN'],
    ['GitHub ghu', 'token=ghu_' + 'abcdefghij1234567890XYZ', 'GH-TOKEN'],
    ['Anthropic', 'sk-ant-api03-abcdefghij0123456789ABCDEFGH', 'ANTHROPIC-KEY'],
  ])('a %s key never leaves in a report', (_n, input, label) => {
    const out = T.redactLog(input, '/h');
    expect(out).toContain(`[REDACTED-${label}]`);
    expect(out).not.toMatch(/[A-Za-z0-9]{24,}/);
    expect(T.redactLog(out, '/h')).toBe(out); // redacting twice changes nothing
  });

  it('redaction keeps Bearer, handles several secrets, folds the home folder, and leaves ordinary text alone', () => {
    expect(T.redactLog('Authorization: Bearer abcdef0123456789ABCDEF.tok-en', '/h')).toBe('Authorization: Bearer [REDACTED-TOKEN]');
    const two = T.redactLog('a=ghp_abcdefghij1234567890XYZ b=sk-ant-api03-XYZ12345678901234567890', '/h');
    expect(two).toMatch(/GH-TOKEN.*ANTHROPIC-KEY/);
    expect(two).not.toMatch(/ghp_|sk-ant/);
    for (const [home2, text] of [['C:\\Users\\alice', 'C:\\Users\\alice\\p'], ['/Users/alice', '/Users/alice/p'], ['/home/alice', '/home/alice/p'], ['/data/data/com.youcoded.app/files/home', '/data/data/com.youcoded.app/files/home/p']]) {
      expect(T.redactLog(`opened ${text}`, home2)).toMatch(/^opened ~[\\/]p$/);
    }
    expect(T.redactLog('C:/Users/alice/proj and C:\\Users\\alice\\proj', 'C:\\Users\\alice')).toBe('~/proj and ~\\proj');
    const plain = 'ask-me-anything about sk-learn; task-runner at /srv/app; Bearer of news; commit 0123456789abcdef0123456789abcdef';
    expect(T.redactLog(plain, '/h')).toBe(plain);
  });

  it('the diagnostics block lists every check in order, flags failures and scrubs the home folder and secrets', async () => {
    fs.mkdirSync(path.join(home, '.claude', 'youcoded-marketplace-cache', 'wecoded-marketplace'), { recursive: true }); // no .git: damaged
    h.exec = (argv) => (argv[1] === 'auth'
      ? { err: `failed at ${home}/bin/claude token=${'ghp_'}${'abcdefghij'}1234567890XYZ` }
      : { out: `${argv[0]} version 1.0\n` });
    h.net = (url) => (url.includes('raw.githubusercontent') ? 200 : 503);
    const text = await T.gatherDiagnostics();
    const keys = ['git:', 'claude:', 'claude auth:', '~/.claude:', 'marketplace cache:', 'network: raw.githubusercontent.com:', 'network: github.com (git protocol):'];
    const at = keys.map((k) => text.indexOf(k));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text).toMatch(/✓ git: git version/);
    expect(text).toMatch(/✗ claude auth:/);
    expect(text).toMatch(/✗ marketplace cache:/);
    expect(text).toMatch(/✓ network: raw/);
    expect(text).toMatch(/✗ network: github\.com/);
    expect(text).toContain('~/bin/claude');
    expect(text).not.toContain(home);
    expect(text).not.toContain('ghp_');
    expect(text.split('\n')[0]).toMatch(/Diagnostics/);
    expect(text.split('\n').at(-1)).toMatch(/Diagnostics/);
  });
});

describe('opening a Development session', () => {
  const open = (args: { cwd: string; initialInput?: string }, defaults?: unknown) => {
    const file = path.join(home, 'defaults.json');
    if (defaults !== undefined) fs.writeFileSync(file, typeof defaults === 'string' ? defaults : JSON.stringify(defaults));
    const createSession = vi.fn((o: any) => ({ id: 's', ...o }) as any);
    T.openDevSessionIn(args, { defaultsPrefPath: file, sessionManager: { createSession }, homedir: () => home });
    return createSession.mock.calls[0][0];
  };

  it.each([
    ['no defaults file', undefined, { skipPermissions: false, model: 'sonnet' }],
    ['a broken defaults file', '{not json', { skipPermissions: false, model: 'sonnet' }],
    ['saved choices (the Skip permissions unlock does not turn it on)', { skipPermissions: true, model: 'opus' }, { skipPermissions: false, model: 'opus' }],
    ['a non-true skip flag and a non-text model', { skipPermissions: 'yes', model: 7 }, { skipPermissions: false, model: undefined }],
  ])('uses the right start-up choices with %s', (_n, defaults, expected) => {
    expect(open({ cwd: '/work/proj', initialInput: 'hello world' }, defaults)).toMatchObject({ cwd: '/work/proj', initialInput: 'hello world', ...expected });
  });
});

describe('setting up a managed development workspace', () => {
  const devRoot = () => path.join(home, 'YouCoded', 'Development');
  const failOn = (word: string) => { h.plan = (argv) => (argv.join(' ').includes(word) ? { code: 128, stderr: 'fatal: could not resolve host: github.com' } : {}); };
  const INVENTORY = { workspace: {}, youcoded: {}, 'wecoded-themes': {}, 'wecoded-marketplace': {} };
  const finished = (name: string, skip: string[] = []) => {
    const dir = path.join(devRoot(), name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'setup.sh'), '#!/bin/bash\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'workspace-repos.json'), JSON.stringify(INVENTORY));
    for (const repo of Object.keys(INVENTORY).filter((r) => r !== 'workspace' && !skip.includes(r))) fs.mkdirSync(path.join(dir, repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'youcoded', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'youcoded', 'desktop', 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, 'my-work.txt'), 'keep');
    return dir;
  };

  it('never writes into a folder already there, never lands where backup would upload it, and a second press joins the first', async () => {
    const taken = path.join(devRoot(), 'youcoded-workspace');
    fs.mkdirSync(taken, { recursive: true });
    fs.writeFileSync(path.join(taken, 'unfinished.txt'), 'do not touch');
    const registered: string[] = [];
    const first = T.setupManagedWorkspace((p) => registered.push(p));
    const second = T.setupManagedWorkspace((p) => registered.push(p));
    expect((await T.workspaceSetupStatus()).state).toBe('running');
    const r: any = await first;
    expect(await second).toEqual(r);
    expect(r.ok).toBe(true);
    expect(r.path).not.toBe(taken);
    expect(r.path.startsWith(devRoot())).toBe(true); // outside ~/YouCoded/Projects, which syncs
    expect(fs.readdirSync(taken)).toEqual(['unfinished.txt']);
    expect(fs.readFileSync(path.join(taken, 'unfinished.txt'), 'utf8')).toBe('do not touch');
    expect(registered).toEqual([r.path]);
    expect(h.spawns.filter((s) => s.argv.includes('clone'))).toHaveLength(1);
    expect(h.spawns.find((s) => s.argv[0] === 'bash')?.cwd).toBe(r.path);
    expect(await T.workspaceSetupStatus()).toEqual({ state: 'ready', path: r.path });
  });

  it.each([['the download', 'git'], ['the setup script', 'setup.sh']])(
    'a failed %s keeps the reason it gave, leaves nothing behind, and can be cleared and retried', async (_n, step) => {
      fs.mkdirSync(path.join(devRoot(), 'youcoded-workspace'), { recursive: true }); // someone's folder stays too
      failOn(step);
      const r: any = await T.setupManagedWorkspace(() => {});
      expect(r.ok).toBe(false);
      expect(r.error).toContain('could not resolve host');
      expect(fs.readdirSync(devRoot())).toEqual(['youcoded-workspace']);
      expect((await T.workspaceSetupStatus()).state).toBe('failed');
      T.clearWorkspaceSetupStatus();
      expect((await T.workspaceSetupStatus()).state).toBe('idle');
      h.plan = () => ({});
      expect(await T.setupManagedWorkspace(() => {})).toMatchObject({ ok: true });
    });

  it('clearing the outcome cannot hide a run that is still going', async () => {
    const run = T.setupManagedWorkspace(() => {});
    T.clearWorkspaceSetupStatus();
    expect((await T.workspaceSetupStatus()).state).toBe('running');
    await run;
  });

  it('reuses a finished copy found on disk, skipping half-made ones and touching nothing', async () => {
    const half = path.join(devRoot(), 'youcoded-workspace');
    fs.mkdirSync(path.join(half, '.git'), { recursive: true }); // clone began, setup never ran
    const partial = finished('youcoded-workspace-2', ['wecoded-marketplace']); // setup died partway
    const good = finished('youcoded-workspace-3');
    // A fresh app start remembers nothing, yet the screen already knows it is ready.
    expect(await T.workspaceSetupStatus()).toEqual({ state: 'ready', path: good });
    const registered: string[] = [];
    expect(await T.setupManagedWorkspace((p) => registered.push(p))).toEqual({ ok: true, path: good });
    expect(h.spawns).toEqual([]);      // no download, no setup script
    expect(registered).toEqual([]);    // not re-added to a project list the person may have trimmed
    expect(fs.readdirSync(half)).toEqual(['.git']);
    expect(fs.existsSync(path.join(partial, 'my-work.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(good, 'my-work.txt'), 'utf8')).toBe('keep');
  });
});

describe('a computer missing a tool setup needs', () => {
  const cloned = () => h.spawns.filter((s) => s.argv.includes('clone'));

  it('installs Git first when there is none', async () => {
    h.tools.git = false;
    expect((await T.setupManagedWorkspace(() => {})).ok).toBe(true);
    expect(h.tools.installs).toBe(1);
    expect(cloned()).toHaveLength(1);
  });

  it.each([
    ['Git cannot be installed', () => { h.tools.git = false; h.tools.gitInstall = { success: false, error: 'no network' }; }],
    ['Node cannot be installed', () => { h.tools.node = 'Node.js is needed to set up YouCoded and couldn\'t be installed: no network'; }],
    ['there is no bash', () => { h.tools.shell = { cmd: 'powershell.exe', args: ['-Command'], label: 'PowerShell' }; }],
  ])('stops before the 1 GB download when %s', async (_n, arrange) => {
    arrange();
    const r = await T.setupManagedWorkspace(() => {});
    expect(r).toMatchObject({ ok: false, step: 'tools' });
    expect(cloned()).toHaveLength(0);
    expect(await T.workspaceSetupStatus()).toMatchObject({ state: 'failed', step: 'tools' });
  });

  // Windows: the Git that is there has its bash beside it, not on PATH.
  it('runs setup with the shell the app found, not a bare "bash"', async () => {
    h.tools.shell = { cmd: '/opt/Git/bin/bash.exe', args: ['-c'], label: 'bash (Git Bash)' };
    await T.setupManagedWorkspace(() => {});
    expect(h.spawns.find((s) => s.argv[1] === 'setup.sh')?.argv[0]).toBe('bash');
    expect(h.spawns.find((s) => s.argv[1] === 'setup.sh')?.cmd).toBe('/opt/Git/bin/bash.exe');
  });

  // Windows line endings in setup.sh would stop bash.
  it('downloads the code with its line endings left alone', async () => {
    await T.setupManagedWorkspace(() => {});
    expect(cloned()[0].argv.slice(2, 4)).toEqual(['-c', 'core.autocrlf=false']);
  });

  it('says whether the download or the setup after it failed', async () => {
    h.plan = (argv) => (argv.includes('clone') ? { code: 128 } : {});
    expect(await T.setupManagedWorkspace(() => {})).toMatchObject({ ok: false, step: 'download' });
    T.clearWorkspaceSetupStatus();
    h.plan = (argv) => (argv.includes('setup.sh') ? { code: 1 } : {});
    expect(await T.setupManagedWorkspace(() => {})).toMatchObject({ ok: false, step: 'setup' });
  });
});
