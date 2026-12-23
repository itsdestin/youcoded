// What the app says about tools and other agents: to the model, and to the person.
import { describe, it, expect } from 'vitest';
import { HarnessSession } from '../src/main/harness/harness-session';
import { sharedDoctrine } from '../src/main/harness/prompts/shared-doctrine';
import { TOOL_GROUPS } from '../src/shared/assistant-types';
import { withoutToolList } from '../src/shared/tool-result-words';
import { didNotRun } from '../src/renderer/utils/tool-outcome';
import { makeOpts, fakeTool, scriptModel, drainTurn } from './helpers/harness-fakes';
import { scriptedModel, stream, toolCallChunk, toolInputChunks, finishChunk, textChunks } from './helpers/scripted-model';
import type { TranscriptEvent } from '../src/shared/types';

const run = async (over: Parameters<typeof makeOpts>[0], model: any, turns = 1) => {
  const session = new HarnessSession(makeOpts({ tools: [fakeTool('Read')], decide: async () => ({ action: 'allow', denyListed: false }), ...over }), async () => model);
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  for (let i = 0; i < turns; i++) await drainTurn(session, 'go');
  return { session, events };
};
const data = (events: TranscriptEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as any);

describe('a tool this assistant has switched off', () => {
  it('is named as switched off, with the tool list kept from the person', async () => {
    const { events } = await run({ blockedTools: new Set(['WebFetch']) }, scriptModel([{ toolCalls: [{ name: 'WebFetch', input: {} }] }, { text: 'ok' }]));
    const said: string = data(events, 'tool-result')[0].toolResult;
    expect(said).toContain('Available: Read');
    expect(withoutToolList(said)).toBe('The WebFetch tool is switched off for this assistant.');
    expect(didNotRun({ status: 'failed', error: said })).toBe(true);
  });

  it('keeps the list from the person for a made-up tool too', () => {
    expect(withoutToolList('Unknown tool Fly. Available: Read, Write.')).toBe('Unknown tool Fly.');
    expect(withoutToolList('Command failed. Available: 3 MB.')).toBe('Command failed. Available: 3 MB.');
  });
});

describe('a service that reuses a tool-call id', () => {
  // WHY: a card is found by its id, so a repeat updated an older reply's card and the new reply showed none.
  it('gives each repeat its own id, in the cards and in what is sent back', async () => {
    const step = (...ids: string[]) => stream(...ids.flatMap((id) => [...toolInputChunks(id, 'Read', '{}'), toolCallChunk(id, 'Read', { file_path: id })]), finishChunk('tool-calls'));
    const done = stream(...textChunks('t', 'ok'), finishChunk('stop'));
    const prompts: any[] = [];
    const model = scriptedModel([step('call_0'), done, step('call_0', 'call_0'), done], prompts);
    const { events } = await run({}, model, 2);
    const used = data(events, 'tool-use').map((d) => d.toolUseId);
    expect(used).toEqual(['call_0', 'call_0_2', 'call_0_3']);
    expect(data(events, 'tool-result').map((d) => d.toolUseId)).toEqual(used);
    const sent = prompts.at(-1).flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    for (const type of ['tool-call', 'tool-result']) {
      expect(sent.filter((p: any) => p.type === type).map((p: any) => p.toolCallId)).toEqual(used);
    }
    const preparing = data(events, 'assistant-thinking').map((d) => d.toolPreparing?.toolCallId).filter(Boolean);
    expect(preparing.filter((id) => !used.includes(id))).toEqual([]);
  });
});

describe('what the app says', () => {
  it('tells the assistant where chats are imported', () => {
    expect(sharedDoctrine({ audience: 'user', tools: true, batching: false, compact: false })).toContain('Settings → Import chats');
  });

  it('says that pictures and sound and connected services can go online', () => {
    for (const id of ['media', 'connected']) expect(TOOL_GROUPS.find((g) => g.id === id)?.hint).toMatch(/online/);
  });
});
