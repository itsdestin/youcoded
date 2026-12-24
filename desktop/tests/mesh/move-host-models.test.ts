// "Move to <device>" and the watching model picker answer from ONE list (main/host-models.ts): the device a chat would go to is asked what it has, and a move is refused `model-missing`
// exactly when that list lacks the chat's model. A chat of the app's own assistant ("native") is movable: the target starts it on the chat's own last model when it has it.
import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import { claudeModels, claudeOwnNames, nativeModels, noModels, resolveChatModel, type HostModels } from '../../src/main/host-models';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';

const NATIVE: HostModels = { ...noModels(), provider: 'native', native: [
  { providerId: 'openrouter', modelId: 'gpt-x', label: 'GPT X' }, { providerId: 'local', modelId: 'llama3', label: 'Llama' },
  { providerId: 'a', modelId: 'dup', label: 'Dup' }, { providerId: 'b', modelId: 'dup', label: 'Dup' },
] };
afterEach(() => bindMeshHost(null));

function host(over: Partial<MoveHostDeps> = {}) {
  const created: unknown[] = [];
  const live = new Map<string, string>();
  bindMeshHost({ sessionIdForChat: (c: string) => live.get(c) ?? null, chatIdForSession: () => null } as never);
  const deps: MoveHostDeps = {
    busy: () => ({ reply: false, waiting: false }), providerOf: () => null, destroySession: async () => true, ownerOf: () => null,
    createSession: async (o) => { created.push(o); live.set('native:c1', 's1'); live.set('claude-code:c2', 's2'); return null; },
    claudeSignIn: async () => 'signed-in',
    modelsFor: async (rt) => (rt === 'native' ? NATIVE : claudeModels()),
    ...over,
  };
  return { app: makeMoveHost(deps), created };
}

describe('one model list for the picker and for a move', () => {
  it('a Claude chat is movable exactly when its model is one the target offers', () => {
    expect(resolveChatModel(claudeModels(), 'claude-code', 'claude-sonnet-4-5')).toMatchObject({ ok: true });
    expect(resolveChatModel(claudeModels(), 'claude-code', 'gpt-x')).toEqual({ ok: false });
    expect(resolveChatModel(noModels(), 'claude-code', 'claude-sonnet-4-5')).toEqual({ ok: false });   // a target with an empty list refuses
    expect(resolveChatModel(claudeModels(), 'claude-code', null)).toEqual({ ok: true });                // a chat that never named a model starts on the target's default
  });
  it('an assistant chat is started only on the SAME provider and model it ran on (the device it ran on says which); another provider that serves the id is never used, and no provider known is refused', () => {
    expect(resolveChatModel(NATIVE, 'native', 'gpt-x', 'openrouter')).toEqual({ ok: true, binding: { providerId: 'openrouter', modelId: 'gpt-x' } });
    expect(resolveChatModel(NATIVE, 'native', 'gpt-x', 'local')).toEqual({ ok: false });       // the model exists on ONE provider here, but the chat ran on another (billed) one
    expect(resolveChatModel(NATIVE, 'native', 'gpt-x', null)).toEqual({ ok: false });
    expect(resolveChatModel(NATIVE, 'native', 'missing', 'openrouter')).toEqual({ ok: false });
    expect(resolveChatModel(NATIVE, 'native', 'dup', 'a')).toEqual({ ok: true, binding: { providerId: 'a', modelId: 'dup' } });   // two providers share an id: the named one is exact
    expect(resolveChatModel(NATIVE, 'native', null, 'a')).toEqual({ ok: false });
  });
  it('the assistant list is built from the target\'s own providers and catalog, with each model labelled', async () => {
    const out = await nativeModels({ providerRegistry: { list: async () => [{ id: 'local', label: 'This computer' }] }, modelCatalog: { get: async () => [{ id: 'llama3', providerId: 'local', label: 'Llama 3' }] } } as never, { providerId: 'local', modelId: 'llama3' });
    expect(out).toMatchObject({ provider: 'native', providerLabels: { local: 'This computer' }, native: [{ providerId: 'local', modelId: 'llama3', label: 'Llama 3' }], binding: { providerId: 'local', modelId: 'llama3' } });
  });
});

describe('the move target checks, then starts, a chat', () => {
  it('a Claude chat on a model the target lacks is refused model-missing before anything starts', async () => {
    const { app, created } = host();
    expect(await app.canStart({ chat: 'claude-code:c2', cwd: os.tmpdir(), runtime: 'claude-code' as const, model: 'gpt-x', provider: null })).toBe('model-missing');
    expect(created).toEqual([]);
  });
  it('the model a person picked instead (a Claude alias) lets a chat whose own model the target lacks start, on that alias', async () => {
    const { app, created } = host();
    const base = { chat: 'claude-code:c2', cwd: os.tmpdir(), runtime: 'claude-code' as const, provider: null };
    expect(await app.canStart({ ...base, model: 'claude-3-old-model' })).toBe('model-missing');
    expect(await app.canStart({ ...base, model: 'sonnet' })).toBeNull();
    expect(await app.startSession({ ...base, model: 'sonnet', sessionId: 'c2' })).toBe(true);
    expect(created).toMatchObject([{ model: 'sonnet' }]);
  });
  it('an assistant chat with a model the target has is movable (no longer refused cannot-start) and starts on THAT model with no question asked', async () => {
    const { app, created } = host();
    const facts = { chat: 'native:c1', cwd: os.tmpdir(), runtime: 'native' as const, model: 'gpt-x', provider: 'openrouter' };
    expect(await app.canStart(facts)).toBeNull();
    expect(await app.startSession({ ...facts, sessionId: 'c1' })).toBe(true);
    expect(created).toEqual([expect.objectContaining({ provider: 'native', resumeSessionId: 'c1', binding: { providerId: 'openrouter', modelId: 'gpt-x' }, skipPermissions: false })]);
  });
  it('an assistant chat whose model the target does not have is refused by name, and nothing starts', async () => {
    const { app, created } = host();
    expect(await app.canStart({ chat: 'native:c1', cwd: os.tmpdir(), runtime: 'native' as const, model: 'not-here', provider: 'openrouter' })).toBe('model-missing');
    expect(await app.startSession({ chat: 'native:c1', cwd: os.tmpdir(), runtime: 'native' as const, model: 'not-here', provider: 'openrouter', sessionId: 'c1' })).toBe(false);
    expect(created).toEqual([]);
  });
  it('M5: an assistant chat that ran on a DIFFERENT provider than the one the target has the model on is refused model-missing, and never started there', async () => {
    const { app, created } = host();
    const facts = { chat: 'native:c1', cwd: os.tmpdir(), runtime: 'native' as const, model: 'gpt-x', provider: 'local' };    // gpt-x exists on 'openrouter' here, the chat ran on 'local'
    expect(await app.canStart(facts)).toBe('model-missing');
    expect(await app.startSession({ ...facts, sessionId: 'c1' })).toBe(false);
    expect(created).toEqual([]);
  });
  it('an assistant chat does not need the Claude account to be signed in', async () => {
    const { app } = host({ claudeSignIn: async () => 'signed-out' });
    expect(await app.canStart({ chat: 'native:c1', cwd: os.tmpdir(), runtime: 'native' as const, model: 'llama3', provider: 'local' })).toBeNull();
    expect(await app.canStart({ chat: 'claude-code:c2', cwd: os.tmpdir(), runtime: 'claude-code' as const, model: 'claude-sonnet-4-5', provider: null })).toBe('signed-out');
  });
  it('a Claude chat starts as it always did (alias, no binding)', async () => {
    const { app, created } = host();
    await app.startSession({ chat: 'claude-code:c2', cwd: os.tmpdir(), runtime: 'claude-code' as const, model: 'claude-sonnet-4-5', provider: null, sessionId: 'c2' });
    expect(created).toEqual([expect.objectContaining({ provider: 'claude', resumeSessionId: 'c2' })]);
    expect((created[0] as { binding?: unknown }).binding).toBeUndefined();
  });
});

describe('the order of the start checks', () => {
  const A = { chat: 'claude-code:c2', cwd: null, runtime: 'claude-code' as const, model: null, provider: null };
  it('a device with no Claude sign-in is told so even when it also cannot make the talk-only folder (the missing hook relay case), and even when the model is unknown', async () => {
    const { app } = host({ claudeSignIn: async () => 'signed-out', talkOnlyDir: async () => { throw new Error('talk-only-relay-missing'); }, modelsFor: async () => noModels() });
    expect(await app.canStart({ ...A, talkOnly: true })).toBe('signed-out');
    expect(await app.canStart({ ...A, cwd: '/nowhere/at/all' })).toBe('signed-out');
  });
  it('a signed-in device still gets the other answers in their old order', async () => {
    const { app } = host({ talkOnlyDir: async () => { throw new Error('talk-only-relay-missing'); } });
    expect(await app.canStart({ ...A, talkOnly: true })).toBe('cannot-start');
  });
  it('an assistant chat is never asked about the Claude sign-in', async () => {
    const { app } = host({ claudeSignIn: async () => 'signed-out' });
    expect(await app.signInRefusal!('native')).toBeNull();
  });
});


// two-computer run: Claude Code missing altogether was reported as "not signed in", with a Sign in button
it('a target with no Claude Code says it is not installed, not that it is signed out', async () => {
  const { app } = host({ claudeSignIn: async () => 'not-installed' });
  expect(await app.signInRefusal!('claude-code')).toBe('claude-missing');
  expect(await app.canStart({ chat: 'claude-code:c2', cwd: os.tmpdir(), runtime: 'claude-code' as const, model: null, provider: null })).toBe('claude-missing');
});

describe('a Claude Code model name outside the built-in ones', () => {
  const takes = (model: string, layers: Array<Record<string, unknown>> = [], env: Record<string, string> = {}): boolean =>
    resolveChatModel({ ...claudeModels(), claudeOwn: claudeOwnNames(layers, env) }, 'claude-code', model).ok;
  it('is refused where nothing says Claude Code could run it', () => {
    expect(takes('glm-9')).toBe(false);
    expect(takes('glm-9', [{ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }])).toBe(false);
  });
  it('is passed on as it is where this computer\'s setup takes it', () => {
    expect(resolveChatModel({ ...claudeModels(), claudeOwn: claudeOwnNames([{ model: 'glm-9' }], {}) }, 'claude-code', 'glm-9')).toEqual({ ok: true, alias: 'glm-9' });
    expect(takes('glm-9', [{ env: { ANTHROPIC_CUSTOM_MODEL_OPTION: 'glm-9' } }])).toBe(true);
    expect(takes('glm-9', [{ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } }])).toBe(true);
    expect(takes('glm-9', [], { CLAUDE_CODE_USE_BEDROCK: '1' })).toBe(true);
    expect(takes('claude-next-9')).toBe(true);
  });
  it('is refused when an allow-list leaves it out, and when it could be read as a command-line option', () => {
    expect(takes('glm-9', [{ availableModels: ['sonnet'] }, { env: { ANTHROPIC_BASE_URL: 'http://gateway' } }])).toBe(false);
    expect(takes('--dangerously-skip-permissions', [], { ANTHROPIC_BASE_URL: 'http://gateway' })).toBe(false);
  });
});
