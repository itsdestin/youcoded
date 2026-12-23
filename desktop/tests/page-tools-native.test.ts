// A chat on one of the app's own models can read and change page data, as a Claude Code chat can.
// Real page program, real session and permission rules; only the model is scripted.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HarnessSession } from '../src/main/harness/harness-session';
import { decidePermission } from '../src/main/harness/permission-engine';
import { readAssistantManifest } from '../src/main/harness/preset-store';
import { presetFromAssistant } from '../src/main/harness/preset-registry';
import { CLOUD_DEFAULT } from '../src/main/harness/capability-profile';
import { rulesForMode } from '../src/shared/permission-types';
import { setPersonalPagesRoot } from '../src/main/claude-code-pages-mcp';
import { pageToolsService } from '../src/main/pages/page-tools-native';
import type { TranscriptEvent } from '../src/shared/types';
import { makeOpts, scriptModel } from './helpers/harness-fakes';

const PAGE_TOOLS = ['mcp__youcoded-pages__ListPages', 'mcp__youcoded-pages__ReadPageData', 'mcp__youcoded-pages__UpdatePageData'];
let base: string;
let personal: string;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'page-tools-native-'));
  personal = path.join(base, 'Personal', 'Pages');
  mkdirSync(path.join(personal, 'groceries'), { recursive: true });
  writeFileSync(path.join(personal, 'groceries', 'page.json'), JSON.stringify({ name: 'Groceries', description: 'What to buy' }));
  writeFileSync(path.join(personal, 'groceries', 'data.json'), JSON.stringify({ savedAt: '2026-10-01T00:00:00Z', data: { items: ['milk'] } }));
  setPersonalPagesRoot(() => personal);
});
afterEach(() => {
  setPersonalPagesRoot(() => null);
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const offered = (over: Record<string, unknown>) => {
  const session = new HarnessSession(makeOpts({ cwd: base, tools: [], toolServices: { pages: pageToolsService(path.join(base, 'program')) }, ...over } as never), async () => ({}) as never);
  return Object.keys((session as unknown as { buildAiTools(): object }).buildAiTools()).filter((n) => n.includes('youcoded-pages'));
};

describe('page data tools on the app’s own models', () => {
  it('reads without asking, asks before changing, and the change reaches the page', async () => {
    const layers = { presetRules: [], modeRules: rulesForMode('ask'), denyList: [], rememberedRules: [] };
    const model = scriptModel([
      { toolCalls: [{ name: PAGE_TOOLS[0], input: {} }] },
      { toolCalls: [{ name: PAGE_TOOLS[1], input: { page: 'groceries' } }] },
      { toolCalls: [{ name: PAGE_TOOLS[2], input: { page: 'groceries', changes: [{ op: 'append', path: ['items'], value: 'eggs' }] } }] },
      { text: 'Done.' },
    ]);
    const asked: string[] = [];
    const session = new HarnessSession(makeOpts({
      cwd: base, tools: [], profile: CLOUD_DEFAULT,
      toolServices: { pages: pageToolsService(path.join(base, 'program')) },
      decide: async (tool: string, subject: string | undefined) => decidePermission(tool, subject, layers),
      askUser: async (req: { toolName: string }) => { asked.push(req.toolName); return { behavior: 'allow' }; },
    } as never), async () => model as never);
    const events: TranscriptEvent[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    await session.send('add eggs');
    const results = events.filter((e) => e.type === 'tool-result').map((e) => JSON.stringify(e.data));
    expect(results.join('\n')).toContain('Groceries');
    expect(results.join('\n')).toContain('milk');
    expect(asked).toEqual([PAGE_TOOLS[2]]);
    expect(JSON.parse(readFileSync(path.join(personal, 'groceries', 'data.json'), 'utf8')).data.items).toEqual(['milk', 'eggs']);
  });

  it('is offered to a chat, to a small model only in a page’s own chat, and never to a helper', () => {
    expect(offered({ profile: CLOUD_DEFAULT })).toEqual(PAGE_TOOLS);
    const small = { ...CLOUD_DEFAULT, maxToolPresentation: 'simplified' };
    expect(offered({ profile: small })).toEqual([]);
    expect(offered({ profile: small, pageChat: true })).toEqual(PAGE_TOOLS);
    expect(offered({ profile: CLOUD_DEFAULT, isSpecialistChild: true })).toEqual([]);
  });

  it('can be read while planning but not changed, and a person’s read-only assistant cannot change it either', () => {
    const layers = { presetRules: [], modeRules: rulesForMode('ask'), denyList: [], rememberedRules: [], planning: true };
    expect(PAGE_TOOLS.map((t) => decidePermission(t, undefined, layers).action)).toEqual(['allow', 'allow', 'deny']);
    const readOnly = readAssistantManifest('quiet', { name: 'Quiet', systemPrompt: 'x', tools: ['Read'] });
    if (!('manifest' in readOnly)) throw new Error(readOnly.error);
    expect(offered({ profile: CLOUD_DEFAULT, blockedTools: presetFromAssistant(readOnly.manifest).blockedTools })).toEqual(PAGE_TOOLS.slice(0, 2));
  });

  it('is taken away when the same chat moves to a small model', () => {
    const session = new HarnessSession(makeOpts({ cwd: base, tools: [], profile: CLOUD_DEFAULT, toolServices: { pages: pageToolsService(path.join(base, 'program')) } } as never), async () => ({}) as never);
    const s = session as unknown as { buildAiTools(): object; profile: unknown };
    const names = () => Object.keys(s.buildAiTools()).filter((n) => n.includes('youcoded-pages'));
    expect(names()).toEqual(PAGE_TOOLS);
    s.profile = { ...CLOUD_DEFAULT, maxToolPresentation: 'simplified' };
    expect(names()).toEqual([]);
  });
});
