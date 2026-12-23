// defineTool(): the ONE pipeline every tool runs through —
// validation and permission gating happen in the DRIVER (it owns pause/resume);
// this wrapper owns execution + uniform truncation + actionable errors.
import { truncateOutput, composeNotice, type TruncateOpts } from './truncate';
import type { NativeTool, ToolContext, ToolResultPayload } from './types';
import { wrapUntrusted } from './untrusted';

export const DEFAULT_CAPS: TruncateOpts = { maxChars: 30_000 };

export type ToolCaps = TruncateOpts & {
  timeoutMs?: number;
  /** The limits follow the model's context window (ToolContext.outputScale). */
  fitsWindow?: boolean;
};

/** Grep's and Glob's deadline: long enough for a real project search, short enough
 *  that a runaway walk of a home folder or network drive ends. */
export const SEARCH_TIMEOUT_MS = 180_000;

/** A signal that aborts when EITHER input does and can never abort an input.
 *  `ctx.signal` is the TURN's signal, and an abort there reads as a user interrupt,
 *  so a tool timeout may only abort its own controller. */
function combineSignals(turn: AbortSignal, own: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const c = new AbortController();
  const onAbort = () => { dispose(); c.abort(); };
  // dispose(), or each search leaves a listener on the turn signal.
  const dispose = () => {
    turn.removeEventListener('abort', onAbort);
    own.removeEventListener('abort', onAbort);
  };
  if (turn.aborted || own.aborted) c.abort();
  else {
    turn.addEventListener('abort', onAbort, { once: true });
    own.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: c.signal, dispose };
}

export function defineTool<A>(
  def: NativeTool<A> & { caps?: ToolCaps },
): NativeTool<A> {
  const caps: ToolCaps = def.caps ?? DEFAULT_CAPS;
  // A closure so the deadline below can race it.
  const runOnce = async (args: A, ctx: ToolContext): Promise<ToolResultPayload> => {
    try {
      const raw = await def.execute(args, ctx);
      const scale = caps.fitsWindow ? ctx.outputScale ?? 1 : 1;
      const t = truncateOutput(raw.text, scale === 1 ? caps : {
        maxChars: Math.round(caps.maxChars * scale),
        maxLines: caps.maxLines && Math.round(caps.maxLines * scale),
      });
      // Applied AFTER the pipeline cap so the tag always closes. wrapUntrusted
      // neutralises a planted closing tag. Errors are never wrapped.
      const framed = def.untrusted && !raw.isError
        ? wrapUntrusted(def.untrusted, t.text)
        : t.text;
      // Tool bound and pipeline cap are folded into one notice, using the TOOL's
      // advice (`moreHint` is the fallback when the cap fires alone).
      const notice = composeNotice(
        raw.bounds,
        t.truncated ? { shown: t.text.length, total: t.totalChars } : null,
        def.moreHint,
      );
      return { ...raw, text: framed + notice };
    } catch (err: any) {
      // Only a thrown tool is labelled cancelled; the driver owns interrupts.
      if (ctx.signal.aborted) return { text: 'Canceled: the user interrupted this operation.', isError: true };
      // Actionable error string, never a bare code.
      return { text: `${def.name} failed: ${err?.message ?? String(err)}`, isError: true };
    }
  };
  return {
    ...def,
    async execute(args: A, ctx: ToolContext): Promise<ToolResultPayload> {
      // A tool with `caps.timeoutMs` gets a derived signal and, on expiry, an error
      // result; the turn keeps going. `ctx.toolTimeoutMs` only shortens (tests).
      const timeoutMs = caps.timeoutMs ? (ctx.toolTimeoutMs ?? caps.timeoutMs) : 0;
      if (timeoutMs > 0) {
        const own = new AbortController();
        const combined = combineSignals(ctx.signal, own.signal);
        const execCtx: ToolContext = { ...ctx, signal: combined.signal };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const TIMED_OUT = Symbol('timed-out');
        const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
          // Abort and settle in one tick so the timeout beats the tool's late answer.
          timer = setTimeout(() => { own.abort(); resolve(TIMED_OUT); }, timeoutMs);
        });
        try {
          const raced = await Promise.race([runOnce(args, execCtx), deadline]);
          if (raced === TIMED_OUT) {
            return {
              text: `${def.name} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped — the search covered too much (a very large folder, or a slow network drive). Narrow it: pass a more specific \`path\` or a tighter pattern.`,
              isError: true,
            };
          }
          return raced;
        } finally {
          if (timer) clearTimeout(timer);
          combined.dispose();
        }
      }
      return runOnce(args, ctx);
    },
  };
}
