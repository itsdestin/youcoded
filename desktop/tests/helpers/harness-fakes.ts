// Shared HarnessSession scaffolding: a REAL session over a scripted model.
import { z } from 'zod';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession, type HarnessSessionOpts } from '../../src/main/harness/harness-session';
import type { HarnessManifest } from '../../src/shared/harness-manifest';
import type { NativeTool } from '../../src/main/harness/tools/types';
import type { PermissionDecision } from '../../src/shared/permission-types';
import type { AskRequest, AskDecision } from '../../src/main/harness/permission-broker';
import { resolveProfile, type CapabilityProfile } from '../../src/main/harness/capability-profile';
import type { ReadyServer } from '../../src/main/harness/mcp/mcp-manager';
import { textChunks, toolCallChunk, finishChunk, stream } from './scripted-model';

/** The cwd every faked session runs in. Resolve expected paths against THIS, not process.cwd(): Windows would attach the runner's drive. */
export const FAKE_SESSION_CWD = 'C:/x';


// Default harness manifest for driver tests (matches the loop suite's).
export const HARNESS: HarnessManifest = {
  schema: 1, id: 'agent', name: 'Agent', systemPrompt: 'sys', tools: [],
  permissionPolicy: 'ask', limits: { maxTokens: 256 },
};

// A permissive fake tool that RECORDS executions. subject undefined by default
// (so tool-layer guards are skipped and decide() is the sole gate). Default
// schema requires file_path — override `schema` for tools with other args.
export function fakeTool(name: string, over: Partial<NativeTool> & { schema?: z.ZodType; onExecute?: (args: any, ctx: any) => any } = {}): NativeTool {
  const calls: any[] = [];
  const t: NativeTool = {
    name,
    description: `fake ${name}`,
    inputSchema: over.schema ?? z.object({ file_path: z.string() }),
    permissionSubject: over.permissionSubject ?? (() => undefined),
    ...(over.interactive ? { interactive: over.interactive } : {}),
    async execute(args, ctx) {
      calls.push(args);
      if (over.onExecute) return over.onExecute(args, ctx);
      return { text: `${name} ran` };
    },
  };
  (t as any).calls = calls;
  return t;
}

/** An installed-skill source that finds nothing: the default, or `syncSkillTool`
 *  scans the real `~/.claude` and the tool set depends on the machine. */
export const EMPTY_SKILL_CATALOG = {
  list: () => [],
  load: (id: string) => { throw new Error(`no skills installed (test catalog): ${id}`); },
};

export function makeOpts(over: Partial<HarnessSessionOpts>): HarnessSessionOpts {
  return {
    sessionId: 's-1', cwd: FAKE_SESSION_CWD, harness: HARNESS,
    binding: { providerId: 'openrouter', modelId: 'm' },
    retryDelays: [1, 1, 1],   // test hook: near-zero backoff so the suite stays fast
    skillCatalog: EMPTY_SKILL_CATALOG,
    // WHY: without this, a test whose model call fails with a network error ran the REAL online
    // check — it passed only while this computer had internet. Tests about "offline" pass their own.
    checkInternet: async () => true,
    ...over,
  } as HarnessSessionOpts;
}

// One scripted step, one streamText consumption. `throwError` surfaces an error
// part instead (text/tools ignored).
export interface ScriptStep {
  text?: string;
  toolCalls?: { name: string; input: unknown }[];
  usage?: { inputTokens?: number; outputTokens?: number };
  throwError?: string;
}

// The Nth doStream call replays the Nth step. Past the script it STOPs rather
// than repeating a tool-calling step for ever.
export function scriptModel(steps: ScriptStep[]) {
  const scripts = steps.map((s, i) => {
    // An error part: doStream still resolves, so the SDK does not retry.
    if (s.throwError !== undefined) return stream({ type: 'error', error: new Error(s.throwError) });
    const chunks: any[] = [];
    if (s.text) chunks.push(...textChunks(`t${i}`, s.text));
    (s.toolCalls ?? []).forEach((tc, j) => chunks.push(toolCallChunk(`c${i}-${j}`, tc.name, tc.input)));
    const reason = (s.toolCalls?.length ?? 0) > 0 ? 'tool-calls' : 'stop';
    chunks.push(finishChunk(reason, s.usage?.inputTokens ?? 1, s.usage?.outputTokens ?? 1));
    return stream(...chunks);
  });
  const terminal = stream(finishChunk('stop'));   // implicit end when the script runs out
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const chunks = call < scripts.length ? scripts[call] : terminal;
      call++;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

// The FIRST doStream call hangs for ever (a stalled local model); `onFirstCall`
// fires so a test can interrupt(). Later calls stop cleanly.
export function hangingFirstCallModel(onFirstCall: () => void) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      call++;
      if (call === 1) {
        onFirstCall();
        // Never enqueue, never close → textStream.next() never resolves on its own.
        return { stream: new ReadableStream<any>({ start() { /* intentionally idle */ } }) };
      }
      return { stream: simulateReadableStream({ chunks: stream(finishChunk('stop')) }) };
    },
  });
}

// A ModelFactory that records the system prompt the SDK actually handed the model
// (the first message of doStream's `options.prompt`), then behaves like
// scriptModel(steps).
export function capturingFactory(sink: string[], steps: ScriptStep[] = [{ text: 'done' }]) {
  const inner = scriptModel(steps);
  return async () => new MockLanguageModelV4({
    doStream: async (options: any) => {
      const systemMessage = (options.prompt as any[] | undefined)
        ?.find((m) => m.role === 'system');
      // Throw, never fall back to '': every "prompt does not contain X" assertion
      // would then pass vacuously.
      if (typeof systemMessage?.content !== 'string') {
        throw new Error(
          `capturingFactory: expected the system message's content to be a string, got: ${JSON.stringify(systemMessage)}`,
        );
      }
      sink.push(systemMessage.content);
      return inner.doStream(options);
    },
  }) as any;
}

export interface MakeSessionOver {
  profile?: CapabilityProfile;
  askUser?: (req: AskRequest) => Promise<AskDecision>;
  model?: any;                       // a scriptModel()/scriptedModel() fake
  contextLength?: number | null;
  tools?: NativeTool[];
  // Added to the default tool set (Glob+Read), not replacing it.
  extraTools?: NativeTool[];
  decide?: (tool: string, subject: string | undefined) => Promise<PermissionDecision>;
  systemPrompt?: string;
  onToolRuns?: (toolCallId: string) => Promise<void>;
  // Subscribe to the session's transcript-event stream (each emitted event is
  // forwarded here) — lets a test assert on the frozen emit surface directly.
  onEvent?: (e: any) => void;
  // Pre-fills protected (non-tool) history so pruning frees little, forcing the SUMMARIZE branch of compaction.
  seedBulkHistoryTokens?: number;
  // Defaults to EMPTY, as EMPTY_SKILL_CATALOG: nothing ambient may change the tool set.
  mcpServers?: ReadyServer[];
  // Shorthand for the one profile field the tool-less-model test needs,
  // without hand-building a whole CapabilityProfile object via `profile`.
  supportsTools?: boolean;
  // HARNESS's tiny output reserve makes compaction trigger and trim budget coincide;
  // pass the production reserve to test "compaction before trimming".
  harness?: HarnessManifest;
}

// Construct a real HarnessSession over a scripted model. Defaults: an allow-all
// decide() and a Glob+Read tool set, so a scripted tool call actually executes
// (and the doom-loop, not a permission ask, is what trips) unless overridden.
export function makeSession(over: MakeSessionOver = {}): HarnessSession {
  const model = over.model ?? scriptModel([{ text: 'ok' }]);
  const tools = over.tools ?? [
    fakeTool('Glob', { schema: z.object({ pattern: z.string() }) }),
    fakeTool('Read'),
    ...(over.extraTools ?? []),
  ];
  // Resolve through the real function so `contextLength` drives window-sized fields
  // (mcpToolBudgetTokens) as production does; other fields still match CLOUD_DEFAULT
  // for a frontier provider.
  const profile: CapabilityProfile = over.profile ?? {
    ...resolveProfile({ providerType: 'openrouter', modelId: 'm', contextLength: over.contextLength ?? null }),
    // WHY: the tools are exactly the ones the test lists. A resolved cloud profile also adds NotifyUser, whose few hundred tokens tip the tests
    // that fill a tiny window to the brim (tests/notify-user.test.tsx covers who gets it).
    runsHere: undefined,
    ...(over.supportsTools !== undefined ? { supportsTools: over.supportsTools } : {}),
  };
  const opts: HarnessSessionOpts = {
    sessionId: 's-1', cwd: FAKE_SESSION_CWD, harness: over.harness ?? HARNESS,
    binding: { providerId: 'openrouter', modelId: 'm' },
    retryDelays: [1, 1, 1],
    tools,
    // Same reason as makeOpts: without this, buildAiTools scans the real
    // ~/.claude and the tool set becomes machine-dependent.
    skillCatalog: EMPTY_SKILL_CATALOG,
    decide: over.decide ?? (async () => ({ action: 'allow', denyListed: false })),
    ...(over.askUser ? { askUser: over.askUser } : {}),
    ...(over.onToolRuns ? { onToolRuns: over.onToolRuns } : {}),
    profile,
    ...(over.contextLength !== undefined ? { contextLength: over.contextLength } : {}),
    ...(over.systemPrompt ? { systemPrompt: over.systemPrompt } : {}),
    mcpServers: over.mcpServers ?? [],
  };
  const session = new HarnessSession(opts, async () => model as any);
  // Forward every transcript event to the test's listener (before any turn runs).
  if (over.onEvent) session.on('transcript-event', over.onEvent);
  // Seed protected bulk history so a later compaction check must SUMMARIZE.
  if (over.seedBulkHistoryTokens && over.seedBulkHistoryTokens > 0) {
    const filler = 'x'.repeat(4000);   // ~1000 tokens per message (chars/4)
    const msgs: any[] = [];
    let tokens = 0;
    for (let i = 0; tokens < over.seedBulkHistoryTokens; i++) {
      // Alternate roles so the history has ≥2 user-delimited turns — the summarize
      // cut needs the 2nd-to-last user message to sit at index > 0 (starting on an
      // assistant keeps the first seeded user off index 0). Big content per message.
      const role = i % 2 === 0 ? 'assistant' : 'user';
      const content = `bulk ${i} ${filler}`;
      msgs.push({ role, content });
      tokens += Math.ceil(content.length / 4);
    }
    session.seedHistory(msgs);
  }
  return session;
}

// Drive one user turn to completion.
export async function drainTurn(session: HarnessSession, text: string): Promise<void> {
  await session.send(text);
}

/** A believable compaction summary: junk or implausibly short ones are refused (compaction.ts isJunkSummary), and
 *  one without the template's headings is asked for again (hasSummaryHeadings). */
export const FAKE_SUMMARY = '## Objective\nThe user is working through a task and asked the assistant for help.\n## Work State\n'
  + 'The assistant read the relevant files, ran the requested searches and reported what it found. '.repeat(6)
  + '\n## Next Move\nContinue from the most recent user request.';
/** The same idea for small windows, where a 700-character summary would not fit. */
export const SHORT_FAKE_SUMMARY = '## Objective\nThe user asked for help with a task.\n## Work State\nThe assistant gathered what it needed and reported back to the user.\n## Next Move\nContinue from the latest request, keeping answers short.';
/** For histories of a few words, where any longer summary would be bigger than what it replaces. */
export const TINY_FAKE_SUMMARY = '## Objective\nEarlier: chatted ok.';
