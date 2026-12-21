// The Claude Code chat's context numbers are measured against the size Claude Code really summarizes at.
// WHY: since 2.1.336 its percentage is of the auto-compact size, and the app multiplied it by the model's full window, so a chat
// holding 193k showed as 480k of 1M (Destin, 2026-12).
import { describe, expect, it } from 'vitest';
import { AutoCompactSizes, withAutoCompact } from '../src/main/claude-auto-compact';
import { isClaudeControlRequest } from '../src/shared/claude-control-types';
import { parseTranscriptLine } from '../src/main/transcript-watcher';

const stats = (over: object = {}) => ({ inputTokens: 192_736, contextTokens: 1_000_000, contextUsedPercent: 48, modelId: 'claude-opus-5-5', ...over });
const run = (s: object, settings: object = {}, env: Record<string, string> = {}, sizes = new AutoCompactSizes(), percent = 52) => {
  const out = withAutoCompact('a', s, percent, settings, env, sizes);
  return { size: out.stats.autoCompact?.size, enabled: out.stats.autoCompact?.enabled, window: out.stats.contextTokens, used: out.stats.contextUsedTokens, left: out.percentLeft, fixed: out.stats.autoCompact?.fixed };
};
const perModel = (size: unknown, model = 'claude-opus-5-5') => ({ modelSettings: { [model]: { autoCompactWindow: size } } });

describe('withAutoCompact', () => {
  it('shows the true count against the default size', () => {
    expect(run(stats())).toMatchObject({ used: 192_736, window: 400_000, left: 52 });
  });
  it('reads the same before and after a reopened chat gets its first message', () => {
    const sizes = new AutoCompactSizes();
    expect(run(stats({ contextUsedPercent: 19 }), {}, {}, sizes, 81)).toMatchObject({ window: 400_000, left: 52 });
    expect(run(stats(), {}, {}, sizes)).toMatchObject({ window: 400_000, left: 52 });
  });
  it.each([
    ['the model\'s own saved size', perModel(200_000), {}, 200_000],
    ['"auto"', perModel('auto'), {}, 400_000],
    ['a size for every model', { autoCompactWindow: 600_000 }, {}, 600_000],
    ['the model\'s own over the general one', { autoCompactWindow: 600_000, ...perModel(200_000) }, {}, 200_000],
    ['another model\'s size is not this one\'s', perModel(200_000, 'claude-fable-5-2'), {}, 400_000],
    ['the computer\'s environment over both', perModel(200_000), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }, 300_000],
    ['never more than the model holds', perModel(5_000_000), {}, 1_000_000],
  ])('follows %s', (_what, settings, env, size) => {
    expect(run(stats({ contextUsedPercent: null }), settings, env as Record<string, string>).size).toBe(size);
  });
  it('a model named with its long-context suffix uses the same saved size', () => {
    expect(run(stats({ modelId: 'claude-opus-5-5[1m]', contextUsedPercent: null }), perModel(200_000)).size).toBe(200_000);
  });
  it('a model that holds 200k is measured against 200k', () => {
    expect(run(stats({ contextTokens: 200_000, inputTokens: 50_000, contextUsedPercent: 25 }))).toMatchObject({ size: 200_000, left: 75 });
  });
  it.each([[{ autoCompactEnabled: false }, {}], [{}, { DISABLE_AUTO_COMPACT: '1' }], [{ env: { DISABLE_COMPACT: 'true' } }, {}]])('switched off: the whole model window (%o %o)', (settings, env) => {
    expect(run(stats(), settings, env as Record<string, string>)).toMatchObject({ enabled: false, window: 1_000_000, left: 81 });
  });
  it('a chat keeps the size it started with when another chat saves a new one, until its own reading says otherwise', () => {
    const sizes = new AutoCompactSizes();
    expect(run(stats(), {}, {}, sizes).size).toBe(400_000);
    expect(run(stats(), perModel(600_000), {}, sizes).size).toBe(400_000);
    expect(run(stats({ contextUsedPercent: 32 }), perModel(600_000), {}, sizes).size).toBe(600_000); // typed in its own terminal
  });
  it('a size no settings file names is read off the chat itself', () => {
    expect(run(stats({ contextUsedPercent: 64 })).size).toBe(300_000);
  });
  it('a size just picked shows at once, though the last reading was against the old one', () => {
    const sizes = new AutoCompactSizes(); let pushed = 0; sizes.onChange(() => pushed++);
    run(stats(), {}, {}, sizes);
    sizes.noteSet('a', 1_000_000);
    expect(pushed).toBe(1);
    expect(run(stats(), perModel(1_000_000), {}, sizes)).toMatchObject({ size: 1_000_000, left: 81 });
    expect(run(stats({ contextUsedPercent: 19 }), perModel(1_000_000), {}, sizes).size).toBe(1_000_000);
  });
  it('follows a real reopened chat through a size typed in its terminal (readings from Claude Code 2.1.350)', () => {
    const sizes = new AutoCompactSizes();
    expect(run(stats({ contextUsedPercent: 19 }), {}, {}, sizes, 81)).toMatchObject({ size: 400_000, left: 52 });
    expect(run(stats({ contextUsedPercent: 32 }), perModel(600_000), {}, sizes, 68)).toMatchObject({ size: 600_000, left: 68 });
  });
  it('figures it cannot use are left as Claude Code gave them', () => {
    expect(withAutoCompact('a', { contextTokens: null }, 40, {}, {}, new AutoCompactSizes())).toEqual({ stats: { contextTokens: null }, percentLeft: 40 });
    expect(run(stats({ inputTokens: 4_000_000 }))).toMatchObject({ left: 52, used: undefined });
  });
});

describe('the size request', () => {
  const ask = (args?: unknown) => isClaudeControlRequest({ kind: 'command', command: 'autocompact', ...(args === undefined ? {} : { args }) });
  it('takes a plain token count and nothing else', () => {
    expect([ask('200000'), ask('1000000')]).toEqual([true, true]);
    expect([ask(), ask(''), ask('auto'), ask('200k'), ask('99'), ask('200000 x'), ask(200000)]).toEqual(Array(7).fill(false));
  });
  it('picked in the popup it leaves no message in the chat; typed in the terminal it does', () => {
    const line = (origin: object) => JSON.stringify({ type: 'user', uuid: 'u', promptId: 'p', origin, message: { role: 'user', content: '<command-name>/autocompact</command-name>\n<command-message>autocompact</command-message>\n<command-args>200000</command-args>' } });
    expect(parseTranscriptLine(line({ kind: 'plugin', name: 'youcoded-control-bridge' }), 's')).toEqual([]);
    expect(parseTranscriptLine(line({ kind: 'human' }), 's')).toHaveLength(1);
  });
});
