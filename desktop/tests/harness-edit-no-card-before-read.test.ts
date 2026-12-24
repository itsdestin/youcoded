// An edit that will only be refused ("read it first") must not ask the person to approve it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessSession } from '../src/main/harness/harness-session';
import { EditTool } from '../src/main/harness/tools/edit';
import { WriteTool } from '../src/main/harness/tools/write';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { makeOpts, drainTurn } from './helpers/harness-fakes';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('approval is not asked for an edit that is refused anyway', () => {
  it.each([
    ['Edit', { file_path: 'notes.txt', old_string: 'weekly', new_string: 'monthly' }],
    ['Write', { file_path: 'notes.txt', content: 'monthly' }],
  ])('%s of a file not read yet', async (name, input) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'no-card-'));
    dirs.push(cwd);
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'weekly');
    const askUser = vi.fn(async () => ({ behavior: 'allow' as const }));
    const seen: any[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', name, input), finishChunk('tool-calls')),
      stream(...textChunks('b', 'ok'), finishChunk('stop')),
    ], seen);
    const session = new HarnessSession(makeOpts({ cwd, tools: [EditTool, WriteTool] as any,
      decide: async () => ({ action: 'ask', denyListed: false }), askUser }), async () => model as any);
    await drainTurn(session, 'change it');
    expect(askUser).not.toHaveBeenCalled();
    expect(JSON.stringify(seen.at(-1))).toContain('Read it first');
    expect(fs.readFileSync(path.join(cwd, 'notes.txt'), 'utf8')).toBe('weekly');
  });
});
