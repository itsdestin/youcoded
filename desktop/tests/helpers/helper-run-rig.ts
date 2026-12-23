// Shared setup for the helper-run scenario files (native-host-helper-runs / native-host-helper-usage): a helper
// ("specialist") hired directly through the host, below the Task tool, with models whose steps can run code at the
// moment the helper's request starts. Builds on tests/helpers/native-host.ts; nothing there is changed.
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { NativeSessionHost } from '../../src/main/harness/native-session-host';
import { resolveSpecialist } from '../../src/main/harness/specialists/registry';
import { stream, textChunks, toolCallChunk, finishChunk } from './scripted-model';

export const EXPLORER = resolveSpecialist('explorer')!;
const BRIEF = 'find the config loader and report where it lives';
/** Two tool steps (different inputs, so the repeat-guard cannot trip), then a final report. */
export const TWO_TOOLS_THEN_REPORT = [
  stream(toolCallChunk('c1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls')),
  stream(toolCallChunk('c2', 'Glob', { pattern: '*.md' }), finishChunk('tool-calls')),
  stream(...textChunks('t', 'REPORT: found it at src/x.ts'), finishChunk('stop')),
];
export const reportScript = (text: string) => stream(...textChunks('t', text), finishChunk('stop'));

/** The one open helper session that is not the chat itself (undefined when none is open). */
export function liveChild(h: NativeSessionHost, parent = 'root-1'): { id: string; entry: any } | undefined {
  const found = [...((h as any).live as Map<string, any>).entries()].find(([id]) => id !== parent);
  return found ? { id: found[0], entry: found[1] } : undefined;
}

/** A model that plays `scripts` one step per request (the last repeats), and calls `onCall(n, child)` first so a test
 *  can fire events on the helper's own session, hang the request, or tear things down at that exact moment.
 *  `getHost` is a thunk because the model must exist before the host that uses it. */
export function hookedModel(getHost: () => NativeSessionHost, scripts: any[][], onCall: (n: number, child: ReturnType<typeof liveChild>) => void | Promise<void> = () => {}) {
  let call = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const n = call++;
      await onCall(n, liveChild(getHost()));
      return { stream: simulateReadableStream({ chunks: scripts[Math.min(n, scripts.length - 1)], initialDelayInMs: null, chunkDelayInMs: null }) };
    },
  });
  return async () => model as any;
}

/** Hire a helper for 'root-1' as a plain reader, waiting for its whole run. */
export const spawn = (h: NativeSessionHost, over: Record<string, unknown> = {}) => h.spawnSpecialist('root-1', {
  specialist: EXPLORER, prompt: BRIEF, workDir: (h as any).live.get('root-1').cwd, parentToolCallId: 'tc-1', description: 'test task',
  token: { parentId: 'root-1', writer: false }, ...over,
} as any);
/** Same, but launched in the background: returns at launch. */
export const spawnBackground = (h: NativeSessionHost, over: Record<string, unknown> = {}) => h.spawnSpecialistBackground('root-1', {
  specialist: EXPLORER, prompt: BRIEF, workDir: (h as any).live.get('root-1').cwd, parentToolCallId: 'tc-1', description: 'find the config loader',
  token: { parentId: 'root-1', writer: false }, ...over,
} as any);
