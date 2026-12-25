// The record behind the line above every conversation and its panel: every chat gets one (even with
// nothing left out), no file bodies ride in it, and the text shown is what the MODEL receives (same
// fitter and budget).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { NOTIFY_INSTRUCTION } from '../src/shared/notify-user';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

const NO_CONTEXT = async () => ({ contextLength: null, totalSlots: null });

const CHUNKS = [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 'p1' },
  { type: 'text-delta', id: 'p1', delta: 'ok' },
  { type: 'text-end', id: 'p1' },
  { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } } },
];
const factory = async () => new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: CHUNKS as any }) }) }) as any;

/** The record the host pushes when a session opens. */
function contextFor(host: NativeSessionHost, sessionId: string, cwd: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no session-context was pushed for this session')), 5000);
    host.on('session-context', (e: any) => {
      if (e.sessionId !== sessionId) return;
      clearTimeout(timer);
      resolve(e.context);
    });
    void host.create({ sessionId, cwd, binding: { providerId: 'openrouter', modelId: 'm' } });
  });
}

describe('what the assistant was given', () => {
  let root: string; let host: NativeSessionHost;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-ctx-'));
    // A .git marker stops the instruction-file walk escaping into the real
    // filesystem above the sandbox — without it this test reads whatever
    // CLAUDE.md happens to sit above /tmp.
    fs.mkdirSync(path.join(root, '.git'));
    host = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, async () => null, async () => null);
  });
  afterEach(async () => { await host.destroyAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  it('pushes a record for a chat where nothing was left out', async () => {
    // Contract R28: the line shows even when nothing extra was given. Its
    // absence would be ambiguous between "nothing was given" and "the app
    // failed to report".
    const ctx = await contextFor(host, 's-plain', root);
    expect(ctx.projectInstructions).toBeNull();
    expect(ctx.droppedMcpServers).toEqual([]);
    expect(ctx.tools.length).toBeGreaterThan(0);
    expect(ctx.modelLabel).toBe('m');
  });

  it('names the project instruction file and says it was NOT cut when it fits', async () => {
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Rules\n\nBe careful.');
    const ctx = await contextFor(host, 's-fits', root);
    expect(ctx.projectInstructions.path).toBe(path.join(root, 'CLAUDE.md'));
    expect(ctx.projectInstructions.truncated).toBe(false);
    expect(ctx.projectInstructions.note).toBeNull();
  });

  it('carries NO file bodies — only the system prompt already in memory', async () => {
    // No skill body may ride into session state or to a phone (hundreds of KB).
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), `# Rules\n\n${'detail '.repeat(500)}`);
    const ctx = await contextFor(host, 's-nobody', root);
    expect(Object.keys(ctx.projectInstructions).sort()).toEqual(['note', 'path', 'truncated']);
    for (const skill of ctx.skills) {
      expect(Object.keys(skill).sort()).toEqual(['description', 'id', 'label']);
    }
    // The prompt itself IS carried — it is assembled at session start and held in
    // memory either way, and it is the whole content of the System tab.
    expect(ctx.systemPrompt.length).toBeGreaterThan(0);
  });

  it('the System tab parts are the assembled prompt, minus the project file', async () => {
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Rules\n\nPROJECT_MARKER');
    const ctx = await contextFor(host, 's-parts', root);
    const ids = ctx.systemPromptSections.map((s: any) => s.id);
    expect(ids).toContain('identity');
    expect(ids).toContain('preset');
    // The project file has its own tab; showing it under System too would say
    // the same thing twice.
    expect(ids).not.toContain('project');
    expect(ctx.systemPromptSections.some((s: any) => s.text.includes('PROJECT_MARKER'))).toBe(false);
    expect(ctx.systemPrompt).toContain('PROJECT_MARKER');
  });

  it('reads one file on demand, cut exactly as the model would receive it', async () => {
    const body = ['# Rules', '', '## One', 'first', '', '## Two', 'second', '', '## Three', 'third'].join('\n');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), body);
    await contextFor(host, 's-text', root);
    const res: any = host.sessionContextText('s-text', 'project');
    expect(res.path).toBe(path.join(root, 'CLAUDE.md'));
    expect(res.full).toBe(body);
    expect(res.text.length).toBeGreaterThan(0);
    expect(res.truncated).toBe(false);
  });

  it('reports captured ancestors and serves only captured bodies after disk changes', async () => {
    const child = path.join(root, 'child'); fs.mkdirSync(child);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'PARENT_SNAPSHOT');
    fs.writeFileSync(path.join(child, 'CLAUDE.md'), 'CHILD_SNAPSHOT');
    const ctx = await contextFor(host, 's-chain', child);
    const files = ctx.projectInstructionFiles.filter((f: any) => f.path.startsWith(root));
    expect(files.map((f: any) => f.path)).toEqual([path.join(root, 'AGENTS.md'), path.join(child, 'CLAUDE.md')]);
    expect(Object.keys(files[0]).sort()).toEqual(['note', 'path', 'truncated']);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'CHANGED');
    const selected: any = host.sessionContextText('s-chain', 'project', files[0].path);
    expect(selected.full).toBe('PARENT_SNAPSHOT');
    expect(ctx.systemPrompt).toContain('PARENT_SNAPSHOT');
    expect(host.sessionContextText('s-chain', 'project', path.join(root, 'other.md'))).toEqual({ error: 'not-found' });
  });

  it('refuses honestly rather than inventing a file', async () => {
    await contextFor(host, 's-none', root);
    expect(host.sessionContextText('s-none', 'project')).toEqual({ error: 'not-found' });
    expect(host.sessionContextText('s-none', 'skill', 'no-such-skill')).toEqual({ error: 'unreadable' });
    expect(host.sessionContextText('never-opened', 'project')).toEqual({ error: 'not-live' });
  });

  // The NotifyUser tool follows a model switch, so the sentence that names it must too (card #383).
  it('switching between a model on this computer and one elsewhere adds and removes the notification sentence', async () => {
    const type = async (b: any) => (b.providerId === 'local' ? 'local-engine' : 'openrouter');
    const h = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, NO_CONTEXT, type as any, async () => null);
    const pushed: any[] = [];
    h.on('session-context', (e: any) => pushed.push(e.context));
    await h.create({ sessionId: 's-notify', cwd: root, binding: { providerId: 'openrouter', modelId: 'away' } });
    const session = (h as any).live.get('s-notify').session;
    const sent = () => session.contextInventory().systemPrompt as string;
    const atStart = sent();
    expect(atStart).toContain(NOTIFY_INSTRUCTION);

    await h.setBinding('s-notify', { providerId: 'local', modelId: 'here' });
    expect(sent()).not.toContain('NotifyUser');
    expect(JSON.stringify(pushed.at(-1).systemPromptSections)).not.toContain('NotifyUser');

    // Back again: byte for byte the prompt it started with, so the provider's cached copy still matches.
    await h.setBinding('s-notify', { providerId: 'openrouter', modelId: 'away' });
    expect(sent()).toBe(atStart);

    await h.create({ sessionId: 's-notify-2', cwd: root, binding: { providerId: 'local', modelId: 'here' } });
    const local = (h as any).live.get('s-notify-2').session;
    expect(local.contextInventory().systemPrompt).not.toContain('NotifyUser');
    await h.setBinding('s-notify-2', { providerId: 'openrouter', modelId: 'away' });
    expect(local.contextInventory().systemPrompt).toContain(NOTIFY_INSTRUCTION);
    await h.destroyAll();
  });

  // The chip and the panel's "Context window" row kept the OLD model's window
  // after a swap until a turn finished on the new one.
  it('a model swap re-pushes the record with the new model and its window, and nothing else', async () => {
    const windowFor = async (b: any) => ({ contextLength: b.modelId === 'small' ? 8192 : 1_000_000, totalSlots: null });
    const h = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, windowFor as any, async () => null, async () => null);
    const pushed: any[] = [];
    h.on('session-context', (e: any) => pushed.push(e.context));
    await h.create({ sessionId: 's-swap', cwd: root, binding: { providerId: 'openrouter', modelId: 'big' } });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].contextWindowTokens).toBe(1_000_000);

    await h.setBinding('s-swap', { providerId: 'openrouter', modelId: 'small' });
    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toEqual({ ...pushed[0], modelLabel: 'small', contextWindowTokens: 8192 });

    // Re-applying the same model changes nothing, so nothing is re-pushed.
    await h.setBinding('s-swap', { providerId: 'openrouter', modelId: 'small' });
    expect(pushed).toHaveLength(2);
    await h.destroyAll();
  });

  // The after-turn slot refresh (a local model's real n_ctx replacing the
  // start-time guess) changes the window too, so it must re-push the record the
  // same way a picker swap does — or the chip keeps the guessed window.
  it('the after-turn slot refresh re-pushes the record with the real window', async () => {
    let window = 4096;
    const windowFor = async () => ({ contextLength: window, totalSlots: null });
    const h = new NativeSessionHost(new SessionStore(new NativeHome(root)), factory, windowFor as any, async () => null, async () => null);
    const pushed: any[] = [];
    h.on('session-context', (e: any) => pushed.push(e.context));
    await h.create({ sessionId: 's-slots', cwd: root, binding: { providerId: 'openrouter', modelId: 'local' } });
    expect(pushed).toHaveLength(1);
    expect(pushed[0].contextWindowTokens).toBe(4096);

    window = 32768; // the engine's real reading, once a turn has loaded the model
    await (h as any).refreshLocalSlots('s-slots', (h as any).live.get('s-slots'));
    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toEqual({ ...pushed[0], contextWindowTokens: 32768 });
    await h.destroyAll();
  });

  it('a session still opens when the context cannot be described', async () => {
    // The record is an explanation; a chat that will not start is a broken app.
    // Proven by making the one thing that reads the disk throw.
    const dir = path.join(root, 'unreadable');
    fs.mkdirSync(dir);
    // A DIRECTORY named CLAUDE.md: existsSync says yes, readFileSync throws EISDIR.
    fs.mkdirSync(path.join(dir, 'CLAUDE.md'));
    fs.mkdirSync(path.join(dir, '.git'));
    await host.create({ sessionId: 's-broken', cwd: dir, binding: { providerId: 'openrouter', modelId: 'm' } });
    expect(await host.getHistoryAsync('s-broken')).not.toBeNull();
  });
});
