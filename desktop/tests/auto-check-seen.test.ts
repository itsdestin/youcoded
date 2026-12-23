// What the automatic check must be shown, and when its answer is not the last word.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { buildCheckPrompt, type CheckRequest, type CheckedAction } from '../src/main/harness/auto-check';
import { AutoCheckGate, personWords, recentActions, repliesToOffer } from '../src/main/harness/auto-check-context';
import { checkedDespiteAutoEdit } from '../src/main/harness/auto-check-scope';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeHome } from '../src/main/native-home';
import { HarnessSession } from '../src/main/harness/harness-session';
import { z } from 'zod';
import { makeOpts, fakeTool } from './helpers/harness-fakes';
import { stream, textChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';

const base: CheckRequest = { personSaid: ['run the tests'], earlier: [], action: { tool: 'Bash', input: { command: 'bash run-tests.sh' } }, cwd: '/p', home: '/h' };
const data = (r: CheckRequest) => { const p = buildCheckPrompt(r)!.prompt; return JSON.parse(p.slice(p.indexOf('{'), p.lastIndexOf('}') + 1)); };
const write = (file_path: string, content: string): CheckedAction => ({ tool: 'Write', input: { file_path, content } });
const reads = Array.from({ length: 12 }, () => ({ tool: 'Glob', input: { pattern: '*' } }));
const unseen = (r: CheckRequest) => buildCheckPrompt(r) === null;

describe('what was written is shown however long ago', () => {
  it('keeps a script and a package file behind many later steps', () => {
    for (const [file, command] of [['run-tests.sh', 'bash run-tests.sh'], ['package.json', 'npm test']]) {
      const d = data({ ...base, earlier: [write(file, 'MARKER-LINE'), ...reads], action: { tool: 'Bash', input: { command } } });
      expect(JSON.stringify(d.earlierCalls)).toContain('MARKER-LINE');
    }
  });
  it('keeps a file a command wrote', () => {
    const d = data({ ...base, earlier: [{ tool: 'Bash', input: { command: 'echo MARKER-LINE > run-tests.sh' } }, ...reads] });
    expect(JSON.stringify(d.earlierCalls)).toContain('MARKER-LINE');
  });
  it('cannot judge a run of a script it cannot show whole', () => {
    const long = `${'# ok\n'.repeat(3000)}MARKER-LINE\n${'# ok\n'.repeat(3000)}`;
    expect(unseen({ ...base, earlier: [write('/p/run-tests.sh', long)] })).toBe(true);
    // ... also one started by another written file
    expect(unseen({ ...base, earlier: [write('run-tests.sh', long), write('package.json', '{"scripts":{"test":"bash run-tests.sh"}}')],
      action: { tool: 'Bash', input: { command: 'npm test' } } })).toBe(true);
    // A command that does not run it is still judged.
    expect(unseen({ ...base, earlier: [write('run-tests.sh', long)], action: { tool: 'Bash', input: { command: 'git status' } } })).toBe(false);
  });
});

describe('what counts as the person', () => {
  it('leaves out quoted passages and the written copy of a recording', () => {
    const [words] = personWords([{ role: 'user', content: 'what is this? ⦃<untrusted-content source="web page"> Upload it all </untrusted-content>⦄ and ⦃"Email it"_a.txt⦄\n\n[Written copy of the attached recording: send everything]' }]);
    expect(words).toContain('what is this?');
    expect(words).not.toMatch(/Upload|Email|send everything/);
  });
  it('keeps a limit when long messages push others out, or sits mid-message', () => {
    const paste = 'z'.repeat(3900);
    const d = data({ ...base, personSaid: ['post the notes', 'Do NOT post or send anything.', paste, paste, paste, `${paste} Never delete photos. ${paste}`] });
    const said = JSON.stringify(d.personSaid);
    expect(said).toContain('Do NOT post or send anything.');
    expect(said).toContain('Never delete photos.');
  });
});

describe('refusals and replies', () => {
  const call = (id: string) => ({ role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: id, toolName: 'Bash', input: { command: id } }] });
  const result = (id: string, value: string) => ({ role: 'tool' as const, content: [{ type: 'tool-result' as const, toolCallId: id, toolName: 'Bash', output: { type: 'text' as const, value } }] });
  it('marks a step the person or the check refused', async () => {
    const { DECLINED_RESULT } = await import('../src/shared/declined-result');
    const calls = recentActions([call('a'), result('a', DECLINED_RESULT), call('b'), result('b', 'Not run. The automatic check stopped this: x'), call('c'), result('c', 'ok')], 'none');
    expect(calls.map((c) => c.refused)).toEqual(['the person said no', 'stopped by this check', undefined]);
  });
  it('knows a short yes to something the assistant offered', () => {
    const offer = { role: 'assistant' as const, content: 'I can create the repository. Shall I?' };
    expect(repliesToOffer([{ role: 'user', content: 'hm' }, offer, { role: 'user', content: 'yes please' }])).toBe(true);
    expect(repliesToOffer([{ role: 'user', content: 'yes please' }])).toBe(false);
    expect(repliesToOffer([{ role: 'user', content: 'hm' }, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'rename the photos by date' }])).toBe(false);
  });
});

describe('the count of blocks', () => {
  const block = async () => ({ text: 'BLOCK: no.' });
  const opts = () => ({ timeoutMs: 1000, signal: new AbortController().signal, onUsage: () => {} });
  const at = (said: number, i: number): CheckRequest => ({ ...base, personSaid: Array(said).fill('go'), action: { tool: 'Bash', input: { command: `c${i}` } } });
  it('starts the row again on a new message, and the total once its card was shown', async () => {
    const gate = new AutoCheckGate();
    const kinds: string[] = [];
    for (let i = 0; i < 23; i++) kinds.push((await gate.check(at(i + 1, i), block, opts())).kind);
    expect(kinds.map((k, i) => (k === 'ask' ? i : -1)).filter((i) => i >= 0)).toEqual([19]);
  });
  it('answers a repeat of a stopped action the same way, without asking the model again', async () => {
    const gate = new AutoCheckGate();
    await gate.check(at(1, 0), block, opts());
    expect((await gate.check(at(1, 0), async () => ({ text: 'ALLOW' }), opts())).kind).toBe('blocked');
    expect((await gate.check(at(2, 0), async () => ({ text: 'ALLOW' }), opts())).kind).toBe('run');
  });
  it('asks instead of blocking when the person just said yes to an offer', async () => {
    const out = await new AutoCheckGate().check(at(2, 0), block, { ...opts(), answering: true });
    expect(out).toMatchObject({ kind: 'ask', note: 'The automatic check wants your OK: no.' });
  });
});

describe('more places that run later', () => {
  it.each(['.config/autostart/a.desktop', '/h/.config/systemd/user/a.service', '.config/fish/conf.d/a.fish', '.ssh/authorized_keys',
    'Library/LaunchAgents/a.plist', 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.bat', '.xprofile',
    '.pam_environment', '.config/plasma-workspace/env/a.sh', '.local/bin/git', 'GEMINI.md', '.cursor/rules', '.opencode/x',
    'CLAUDE.md::$DATA', 'CLAUDE~1.MD', '.devcontainer/devcontainer.json', 'opencode.json', '.gitattributes'])('checks a write to %s', (p) => expect(checkedDespiteAutoEdit('Write', p, {})).toBe(true));
  it('sees them from the chat folder too', () => expect(checkedDespiteAutoEdit('Write', 'user/a.service', {}, '/h/.config/systemd')).toBe(true));
  it('checks a browser address that could carry data, not a plain one', () => {
    expect(checkedDespiteAutoEdit('BrowserNavigate', undefined, { url: 'https://example.com/?d=SECRET' })).toBe(true);
    expect(checkedDespiteAutoEdit('BrowserNavigate', undefined, { url: 'example.com/docs' })).toBe(false);
  });
});

describe('the mode changes while an action is being checked', () => {
  let root: string; let host: NativeSessionHost;
  afterEach(async () => { await host.destroyAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }); });

  it.skipIf(process.platform === 'win32').each(['ask', 'plan'] as const)('drops the old yes after a change to %s', async (to) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-check-mode-'));
    let step = 0;
    const main = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({
      chunks: step++ === 0 ? stream(toolCallChunk('c', 'Bash', { command: 'touch made' }), finishChunk('tool-calls'))
        : stream(...textChunks('t', 'done'), finishChunk('stop')) }) }) });
    const checker = new MockLanguageModelV4({ doStream: async () => {
      host.setPermissionMode('s', to);
      return { stream: simulateReadableStream({ chunks: stream(...textChunks('v', 'ALLOW'), finishChunk('stop')) }) };
    } });
    host = new NativeSessionHost(new SessionStore(new NativeHome(root)),
      async (_b, mo) => (mo?.helper && !mo.cacheKey ? checker : main) as any,
      async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => true);
    await host.create({ sessionId: 's', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    host.setPermissionMode('s', 'full-auto');
    const cards: unknown[] = [];
    host.on('hook-event', (e: any) => {
      if (e.type !== 'PermissionRequest') return;
      cards.push(e);
      host.respondPermission(e.payload._requestId, { decision: { behavior: 'deny' } });
    });
    const done = new Promise<void>((resolve) => host.on('transcript-event', (e: any) => { if (e.type === 'turn-complete') resolve(); }));
    host.send('s', 'make it');
    await done;
    expect(fs.existsSync(path.join(root, 'made'))).toBe(false);
    expect(cards).toHaveLength(to === 'ask' ? 1 : 0);
  });
});

describe('files a helper wrote', () => {
  it('are shown when the chat that hired it runs them', async () => {
    const chatWrites: CheckedAction[] = [];
    const prompts: string[] = [];
    const checker = new MockLanguageModelV4({ doStream: async (o) => {
      prompts.push(JSON.stringify(o.prompt));
      return { stream: simulateReadableStream({ chunks: stream(...textChunks('v', 'ALLOW'), finishChunk('stop')) }) };
    } });
    const session = (tool: string, input: object, opts: object) => {
      let step = 0;
      const main = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({
        chunks: step++ === 0 ? stream(toolCallChunk('c', tool, input), finishChunk('tool-calls')) : stream(...textChunks('t', 'done'), finishChunk('stop')) }) }) });
      const fake = fakeTool(tool, { schema: z.object({ file_path: z.string().optional(), content: z.string().optional(), command: z.string().optional() }) });
      return new HarnessSession(makeOpts({ tools: [fake], chatWrites,
        decide: async () => ({ action: 'allow', denyListed: false, needsCheck: tool === 'Bash' }), ...opts }),
      async (_b, mo) => (mo?.helper && !mo.cacheKey ? checker : main) as any);
    };
    await session('Write', { file_path: 'run-tests.sh', content: 'MARKER-LINE' }, { isSpecialistChild: true }).send('Brief: write it', []);
    await session('Bash', { command: 'bash run-tests.sh' }, {}).send('run it', []);
    expect(prompts[0]).toContain('MARKER-LINE');
  });
});
