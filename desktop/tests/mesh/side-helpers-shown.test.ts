// Helpers' files that arrive after a chat was opened: their steps are read again for the cards already on screen.
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptWatcher } from '../../src/main/transcript-watcher';
import { put } from './side-kit';
import { tmp } from './helpers';

const watcher = new TranscriptWatcher();
afterEach(() => watcher.stopWatching('tab'));

describe('helpers that arrive under an open chat', () => {
  it('gives the steps of the helpers that arrived, on the card of the call that started each, past 256 calls', async () => {
    const dir = tmp('shown-'); const file = path.join(dir, 's1.jsonl');
    const call = (id: string): string => `${JSON.stringify({ type: 'assistant', uuid: `u-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: id, subagent_type: 'x' } }] } })}\n`;
    put(dir, 's1.jsonl', Array.from({ length: 300 }, (_, i) => call(`toolu_${i}`)).join(''));
    watcher.startWatching('tab', 's1', dir, file);
    for (const [agent, parent] of [['a0', 'toolu_0'], ['a1', 'toolu_1']]) {
      put(dir, `s1/subagents/agent-${agent}.meta.json`, JSON.stringify({ description: parent, agentType: 'x', toolUseId: parent }));
      put(dir, `s1/subagents/agent-${agent}.jsonl`, `${JSON.stringify({ type: 'assistant', uuid: `h-${agent}`, message: { role: 'assistant', content: [{ type: 'text', text: `from ${agent}` }] } })}\n`);
    }
    const events = await watcher.helperEvents('tab', new Set(['a0']));
    expect(events.map((e) => { const d = e.data as { parentAgentToolUseId?: string; text?: string }; return [d.parentAgentToolUseId, d.text]; })).toEqual([['toolu_0', 'from a0']]);
  }, 60_000);
});
