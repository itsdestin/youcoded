// What belongs to a chat, by chat type, from a made-up home.
import { describe, expect, it } from 'vitest';
import { listSide, validKey } from '../../src/main/mesh/side-files/list';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put } from './side-kit';

const keys = async (chat: string, h: ReturnType<typeof home>): Promise<string[]> => [...(await listSide({ chat, roots: h.roots, file: null })).list.keys()].sort();

describe('what belongs to a chat', () => {
  it('a Claude Code chat: its whole side folder (wherever it is), its to-do files and the plans it names', async () => {
    const h = home(); claudeChat(h);
    expect(await keys(CC_CHAT, h)).toEqual([
      'plan/quiet-fox.md',
      'side/something-new/kept.bin',
      'side/subagents/agent-a1.jsonl', 'side/subagents/agent-a1.meta.json', 'side/subagents/workflows/wf_1/agent-b2.jsonl', 'side/subagents/workflows/wf_1/journal.jsonl',
      'side/tool-results/has space.txt', 'side/tool-results/toolu_01.txt', 'side/tool-results/toolu_02.txt',
      'side/workflows/wf_1.json',
      'task/.highwatermark', 'task/1.json',
    ]);
  });
  it('a YouCoded chat: its helpers and their helpers, their reports and its notes files', async () => {
    const h = home(); nativeChat(h);
    expect(await keys(NATIVE_CHAT, h)).toEqual([
      'helper/child-1.delegations.json', 'helper/child-1.jsonl', 'helper/child-2.jsonl', 'helper/child-2.shells.json', 'helper/grandchild.jsonl',
      'own/delegations.json', 'own/shells.json', 'report/child-1.report.md',
    ]);
  });
  it('a chat with nothing beside it lists nothing; a made-up id lists nothing', async () => {
    const h = home(); claudeChat(h);
    expect(await keys('claude-code:00000000-0000-4000-8000-000000000000', h)).toEqual([]);
    expect(await keys('claude-code:../x', h)).toEqual([]);
  });
  it('a name from another device is taken only in an allowed shape', () => {
    for (const bad of ['side/../x', 'side/.lock', 'side/a//b', 'side/a\\b', 'side/c:/x', '/etc/passwd', 'task/../../x', 'task/.lock', 'plan/x.sh', 'plan/a/b.md', 'side/a/b/c/d/e/f/g', 'side', 'other/x', 'side/x.', 'own/x.json']) expect(validKey('claude-code', bad), bad).toBe(false);
    for (const bad of ['helper/../a.jsonl', 'helper/a/b.jsonl', 'helper/a.txt', 'own/providers.json', 'report/a.md', 'side/x', 'task/1.json']) expect(validKey('native', bad), bad).toBe(false);
    for (const ok of ['side/tool-results/toolu_01.txt', 'task/12.json', 'plan/quiet-fox.md']) expect(validKey('claude-code', ok), ok).toBe(true);
    for (const ok of ['helper/child-1.jsonl', 'own/plans.json', 'report/child-1.report.md']) expect(validKey('native', ok), ok).toBe(true);
  });
  it('names with spaces and in any language travel; what cannot travel is counted', async () => {
    const h = home(); claudeChat(h); const side = `${PROJECT}/${CC_ID}/tool-results`;
    put(h.projects, `${side}/réponse très longue 日本語.txt`, 'x');
    // (Windows cannot make either of these two: "?" is refused and a final dot is dropped)
    const odd = process.platform === 'win32' ? [] : ['what?.txt', 'trailing.']; for (const n of odd) put(h.projects, `${side}/${n}`, 'x');
    put(h.projects, `${PROJECT}/${CC_ID}/a/b/c/d/e/f/deep.txt`, 'x');
    const r = await listSide({ chat: CC_CHAT, roots: h.roots, file: null });
    expect(r.list.has('side/tool-results/réponse très longue 日本語.txt')).toBe(true);
    expect(r.skipped).toBe(1 + odd.length);
  });
});
