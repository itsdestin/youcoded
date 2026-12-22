// Scripted mock model emitting RAW LanguageModelV4 stream parts (tool input is a JSON string, finishReason is
// { unified, raw }, usage is nested).
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

/** One text bubble, one delta, so the emitted stream matches what SessionStore.readEvents coalesces. */
export function textChunks(id: string, text: string) {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ];
}

/** One text-delta part per string, sharing `id`, to exercise same-partId coalescing. */
export function multiDeltaTextChunks(id: string, ...texts: string[]) {
  return [
    { type: 'text-start', id },
    ...texts.map((delta) => ({ type: 'text-delta', id, delta })),
    { type: 'text-end', id },
  ];
}

/** reasoning-start/delta/end framing for one thinking block. */
export function reasoningChunks(id: string, text: string) {
  return [
    { type: 'reasoning-start', id },
    { type: 'reasoning-delta', id, delta: text },
    { type: 'reasoning-end', id },
  ];
}

/** One tool-call part. `input` is serialized to a JSON string (the raw shape);
 *  streamText parses it back to an object before the driver sees it. */
export function toolCallChunk(toolCallId: string, toolName: string, input: unknown) {
  return { type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) };
}

/** Raw provider tool-input stream parts for one call (`id` + `delta`). Pair with toolCallChunk(): the call only runs
 *  when the completed part arrives. */
export function toolInputChunks(toolCallId: string, toolName: string, ...deltas: string[]) {
  return [
    { type: 'tool-input-start', id: toolCallId, toolName },
    ...deltas.map((delta) => ({ type: 'tool-input-delta', id: toolCallId, delta })),
    { type: 'tool-input-end', id: toolCallId },
  ];
}

export function finishChunk(reason: string, inTok = 1, outTok = 1) {
  return { type: 'finish', finishReason: { unified: reason, raw: reason }, usage: { inputTokens: { total: inTok }, outputTokens: { total: outTok } } };
}

/** A full scripted stream (one streamText call). */
export function stream(...chunks: any[]) {
  return [{ type: 'stream-start', warnings: [] }, ...chunks];
}

/** A model whose doStream returns a DIFFERENT scripted stream per call, driven
 *  by a call counter — this is how one turn drives multiple steps. Also records
 *  the prompt each call saw (for history assertions). */
export function scriptedModel(scripts: any[][], seenPrompts?: any[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async (req: any) => {
      seenPrompts?.push(req.prompt);
      const chunks = scripts[Math.min(call, scripts.length - 1)];
      call++;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}
