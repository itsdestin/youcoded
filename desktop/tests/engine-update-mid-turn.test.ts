// A chat on a local model is busy for its whole turn, not only while text streams: an engine swap between two steps
// (a tool running, a permission question waiting) would cut the reply off.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarnessSession } from '../src/main/harness/harness-session';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { NativeHome } from '../src/main/native-home';
import { EngineManager } from '../src/main/engine/engine-manager';
import { holdLocalTurn, localTurnOpen } from '../src/main/engine/local-turns';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { makeOpts, fakeTool } from './helpers/harness-fakes';

function turn(providerType: 'local-engine' | 'openrouter') {
  const during = { factory: [] as boolean[], tool: [] as boolean[] };
  const read = fakeTool('Read', { onExecute: () => { during.tool.push(localTurnOpen()); return { text: 'ok' }; } });
  const model = scriptedModel([stream(toolCallChunk('c1', 'Read', { file_path: 'f' }), finishChunk('tool-calls', 1, 1)),
    stream(...textChunks('z', 'done'), finishChunk('stop', 1, 1))], []);
  const base = makeOpts({ tools: [read], decide: async () => ({ action: 'allow', denyListed: false }) });
  const profile = resolveProfile({ providerType, modelId: 'm', contextLength: null });
  const s = new HarnessSession({ ...base, profile },
    async () => { during.factory.push(localTurnOpen()); return model as any; });
  return { s, during };
}

describe('a chat turn on a local model', () => {
  it('is open while its tool runs, and closed when the reply ends', async () => {
    const { s, during } = turn('local-engine');
    await s.send('go');
    // Not yet at the model build: the turn's own first request must still be able to swap in a new engine.
    expect(during).toEqual({ factory: [false], tool: [true] });
    expect(localTurnOpen()).toBe(false);
  });

  it('on a cloud model never holds the engine', async () => {
    const { s, during } = turn('openrouter');
    await s.send('go');
    expect(during.tool).toEqual([false]);
  });
});

describe('the engine while a turn is open', () => {
  let root: string | undefined;
  let release: (() => void) | undefined;
  afterEach(() => {
    release?.();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  function manager() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-turn-'));
    const mgr = new EngineManager(new NativeHome(root), path.join(root, 'userData'), 9999, { configApplyPollMs: 5 });
    const stop = vi.fn(async () => {});
    Object.assign(mgr as any, { supervisor: { busy: () => false, status: () => 'running', stop }, supervisorBinary: '/old' });
    return { mgr, stop };
  }

  it('waits to swap in a new build until the reply ends', async () => {
    const { mgr } = manager();
    release = holdLocalTurn();
    const progress = vi.fn();
    let done = false;
    const waiting = (mgr as any).waitForReplyBeforeSwap({ binaryPath: '/new' }, progress).then(() => { done = true; });
    // settle: several 5 ms polls go by, so a swap that ignored the open turn would have finished
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false);
    expect(progress).toHaveBeenCalledWith({ kind: 'waiting' });
    release();
    await waiting;
  });

  it('keeps the running engine when another request asks for the new build', async () => {
    const { mgr, stop } = manager();
    release = holdLocalTurn();
    await (mgr as any).rebuildSupervisor({ binaryPath: '/new' });
    expect(stop).not.toHaveBeenCalled();
    expect((mgr as any).supervisorBinary).toBe('/old');
  });
});
