// CORE_TOOLS and the manifest's NATIVE_TOOL_NAMES stay in lockstep: an advertised but
// unregistered tool makes presets call something that does not exist.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CORE_TOOLS } from '../src/main/harness/tools';
import { NATIVE_TOOL_NAMES, CONDITIONAL_TOOL_NAMES } from '../src/shared/harness-manifest';
import { createSkillTool } from '../src/main/harness/tools/skill';
import { createTaskTool } from '../src/main/harness/tools/task';
import { ModelSearchTool } from '../src/main/harness/tools/model-search';
import { GlobTool } from '../src/main/harness/tools/glob';
import { ReadTool } from '../src/main/harness/tools/read';
import { BashTool } from '../src/main/harness/tools/bash';
import { GrepTool } from '../src/main/harness/tools/grep';
import { WebSearchTool } from '../src/main/harness/tools/web-search';
import { mcpToolsFor } from '../src/main/harness/mcp/mcp-tools';

// WHY string[]: the tests probe cross-membership with arbitrary names from the other list.
const registered: string[] = CORE_TOOLS.map((t) => t.name).sort();
const advertised: string[] = [...NATIVE_TOOL_NAMES].sort();

describe('tool registry ↔ manifest parity', () => {

  it('every advertised NATIVE_TOOL_NAME is a registered CORE_TOOL', () => {
    const missing = advertised.filter((name) => !registered.includes(name));
    expect(missing, `advertised but NOT registered: ${missing.join(', ')}`).toEqual([]);
  });

  it('every registered CORE_TOOL is advertised in NATIVE_TOOL_NAMES', () => {
    const unadvertised = registered.filter((name) => !advertised.includes(name));
    expect(unadvertised, `registered but NOT advertised: ${unadvertised.join(', ')}`).toEqual([]);
  });

  it('registered tool names are unique (no accidental double-registration)', () => {
    expect(registered.length).toBe(new Set(registered).size);
  });

  it('the two sets are exactly equal', () => {
    expect(registered).toEqual(advertised);
  });

  it('G-1: BashOutput and KillShell are registered AND advertised', () => {
    expect(registered).toContain('BashOutput');
    expect(registered).toContain('KillShell');
    expect(advertised).toContain('BashOutput');
    expect(advertised).toContain('KillShell');
  });
});

// Conditional tools (Skill) are attached per session only, so they are not advertised.
describe('conditional tools stay OUT of the advertised set', () => {
  it('Skill is not advertised — its existence depends on the model', () => {
    expect([...NATIVE_TOOL_NAMES]).not.toContain('Skill');
  });

  it('Skill is not a static CORE_TOOL either — it needs a runtime catalog', () => {
    expect(CORE_TOOLS.map((t) => t.name)).not.toContain('Skill');
  });

  it('but it IS implemented — conditional must not mean absent', () => {
    // Without this, "not in either list" would also describe a Skill tool that
    // was never written, and the two assertions above would pass on nothing.
    const tool = createSkillTool({ list: () => [{ id: 'x', description: 'd' }], load: () => { throw new Error('unused'); } });
    expect(tool.name).toBe('Skill');
  });

  it('every conditional name is genuinely absent from the advertised set', () => {
    for (const name of CONDITIONAL_TOOL_NAMES) expect(advertised).not.toContain(name);
  });

  // Task is attached only when profile.canDelegate, outside CORE_TOOLS; conditional must not
  // come to mean never built.
  it('but Task IS implemented — conditional must not mean absent', () => {
    const tool = createTaskTool();
    expect(tool.name).toBe('Task');
  });

  // ModelSearch rides the same canDelegate gate.
  it('but ModelSearch IS implemented — conditional must not mean absent', () => {
    expect(ModelSearchTool.name).toBe('ModelSearch');
  });
});

// -----------------------------------------------------------------------
// The bounds contract, for every tool including future ones:
//   (1) a tool that cuts its own output sets `bounds` on that call;
//   (2) a tool the pipeline's char limit can cap declares a static `moreHint`, or the model
//       gets a byte count and no way to widen.

// Tools that CANNOT exceed their cap, listed with the reason so it is reviewable.
const BOUNDS_EXEMPT: Record<string, string> = {
  // Not wrapped by defineTool at all (ask-user-question.ts) — the driver
  // routes it straight to askUser() and execute() never runs, so neither
  // half of the contract applies.
  AskUserQuestion: 'interactive; defineTool never wraps it and execute() never runs',
  // text is one fixed sentence (propose-automation.ts); the proposal itself goes to the app, not back to the model.
  ProposeAutomation: 'returns one fixed sentence, never file or process output',
  // text is `Todo list updated: N items, M completed.` — depends only on the
  // COUNT of todos in the call, never their content, so it cannot approach
  // the 30k-char cap under normal use.
  TodoWrite: 'returns a fixed-size acknowledgement, never file or process output',
  // text is `Overwrote/Created ${file_path} (${content.length} chars).` — a
  // one-line confirmation; the actual diff rides `structuredPatch`, which
  // defineTool's truncation never touches.
  Write: 'returns a one-line confirmation; the diff rides structuredPatch',
  // text is `Edited ${file_path}.` — same shape as Write.
  Edit: 'returns a one-line confirmation; the diff rides structuredPatch',
  // text is `Sent N file(s) to the user.` or a per-path error list — same
  // one-line-confirmation shape as Write/Edit; it names files, it never
  // returns their contents.
  SendUserFile: 'returns a one-line confirmation or a per-path error list; never file or process output',
  // text is `Sent N link(s) to the user.` or a per-URL error list — same
  // one-line-confirmation shape as SendUserFile; it names URLs, it never
  // returns their contents.
  SendUserLink: 'returns a one-line confirmation or a per-URL error list; never HTML or page content',
  // Doc-comment write tools return one line naming path and comment id, never the text
  // (ReadFileComments is not exempt).
  ReplyToComment: 'returns a one-line confirmation naming path + comment id; never the comment text',
  ResolveComment: 'returns a one-line confirmation naming path + comment id; never the comment text',
  ReopenComment: 'returns a one-line confirmation naming path + comment id; never the comment text',
  AddComment: 'returns a one-line confirmation naming path + the new comment id; never the comment text',
  MoveComment: 'returns a one-line confirmation naming path + comment id; never the comment text',
  // Skill is NOT exempt: its execute() returns the SKILL.md body uncapped (only the slash
  // command path calls fitInjection).
};

describe('every bounded tool declares its bounds', () => {
  it('exemptions are all real tools, so the list cannot rot', () => {
    // Prevents a renamed or removed tool from silently keeping a stale
    // exemption around, which would then apply to nothing (a check that
    // always passes vacuously and gives false confidence).
    const known = new Set([...NATIVE_TOOL_NAMES, ...CONDITIONAL_TOOL_NAMES]);
    for (const name of Object.keys(BOUNDS_EXEMPT)) expect(known).toContain(name);
  });

  it('Bash, Grep, Glob, Read and WebSearch all declare bounds when driven past their cap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounds-manifest-'));
    try {
      for (let i = 0; i < 2_100; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), 'needle\n');
      const ctx = { sessionId: 't', cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [] } as any;

      // Glob: RESULT_LIMIT (2,000) < the 2,100 files just created, so the walk
      // withholds real hits — the exact case `bounds` exists to describe.
      const glob = await GlobTool.execute({ pattern: '*.ts' }, ctx);
      expect(glob.bounds, 'Glob').toBeDefined();

      // Read: limit:10 against a 5,000-line file leaves lines 11-5000 unread.
      const big = path.join(dir, 'big.txt');
      fs.writeFileSync(big, Array.from({ length: 5_000 }, (_, i) => `l${i}`).join('\n'));
      const read = await ReadTool.execute({ file_path: big, limit: 10 }, ctx);
      expect(read.bounds, 'Read').toBeDefined();

      // Bash: 300,000 chars of stdout blows past the 22,000+6,000-char
      // head/tail retention window bash.ts keeps under its own cap.
      const bash = await BashTool.execute({ command: `node -e "process.stdout.write('q'.repeat(300000))"` }, ctx);
      expect(bash.bounds, 'Bash').toBeDefined();

      // Grep content mode past the 24,000+6,000 retention window. Output must exceed ~64KB (under
      // rg's --max-count 500): one stdout chunk smaller than that lands whole in `head` and
      // `dropped` never flips.
      const grepFile = path.join(dir, 'grep-target.txt');
      fs.writeFileSync(grepFile, Array.from({ length: 480 }, (_, i) => `needle line ${i} ${'x'.repeat(280)}`).join('\n'));
      const grep = await GrepTool.execute({ pattern: 'needle', path: 'grep-target.txt', output_mode: 'content' }, ctx);
      expect(grep.bounds, 'Grep').toBeDefined();

      // WebSearch: needs its injected search service; return more than the
      // 8-result display cap so `unique.length > shown.length`.
      const manyResults = Array.from({ length: 20 }, (_, i) => ({ title: `r${i}`, url: `https://example.com/${i}`, snippet: 's' }));
      const searchCtx = { ...ctx, services: { search: { search: async () => ({ results: manyResults, source: 'fake' }) } } };
      const search = await WebSearchTool.execute({ query: 'q' }, searchCtx);
      expect(search.bounds, 'WebSearch').toBeDefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it('the Skill tool declares a static moreHint fallback for its unbounded SKILL.md body', () => {
    // A large SKILL.md can hit the pipeline cap, so Skill must keep its static moreHint.
    const tool = createSkillTool({ list: () => [{ id: 'x', description: 'd' }], load: () => { throw new Error('unused'); } });
    expect(tool.moreHint, 'Skill can exceed the pipeline cap (unbounded SKILL.md) and must keep declaring a static moreHint').toBeTruthy();
  });

  it('no tool advises a parameter its own schema does not accept', () => {
    // Advice strings (moreHint too) must not name a parameter the tool's schema lacks, such as
    // offset/limit for Bash.
    for (const tool of CORE_TOOLS) {
      // zod v4's ZodObject exposes `.shape` directly (the `_def.shape()`
      // accessor form was zod v3) — verified against the installed
      // "zod": "^4.4.3" in package.json, not assumed from the brief's snippet.
      const shape = (tool.inputSchema as any)?.shape ?? {};
      const params = new Set(Object.keys(shape));
      const advice = `${tool.description} ${tool.shortDescription ?? ''} ${tool.moreHint ?? ''}`;
      for (const word of ['offset', 'limit']) {
        if (advice.includes(word) && !params.has(word)) {
          throw new Error(`${tool.name} mentions "${word}" but its schema has no such parameter (has: ${[...params].join(', ')})`);
        }
      }
    }
  });
});

// -----------------------------------------------------------------------
// Sweeps every CORE_TOOL for a static moreHint, beyond the few driven past the cap above.
describe('every non-exempt CORE_TOOL declares a static moreHint', () => {
  it('reuses BOUNDS_EXEMPT: a tool that can never approach the cap needs no fallback for it', () => {
    for (const tool of CORE_TOOLS) {
      // AskUserQuestion is `interactive` — the driver never runs its execute()
      // via defineTool, so the pipeline cap (and thus moreHint) never applies.
      if (BOUNDS_EXEMPT[tool.name] || tool.interactive) continue;
      expect(tool.moreHint, `${tool.name} can exceed its cap but declares no static moreHint fallback`).toBeTruthy();
    }
  });
});

// -----------------------------------------------------------------------
// MCP tools are built at runtime (mcpToolsFor), outside CORE_TOOLS, so the sweeps above
// cannot see a missing moreHint there.
describe('MCP-derived tools declare a static moreHint too (structural gap the CORE_TOOLS sweep above cannot see)', () => {
  function fakeServer(toolNames: string[]) {
    return {
      id: 'test-server',
      label: 'Test Server',
      tools: toolNames.map((name) => ({ name, description: `desc for ${name}`, inputSchema: { type: 'object' } })),
      call: async () => ({ text: '', isError: false }),
    } as any;
  }

  it('every tool mcpToolsFor() wraps declares a non-empty moreHint', () => {
    const tools = mcpToolsFor(fakeServer(['search', 'send_email', 'wipe_all']));
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.moreHint, `${tool.name} (MCP-derived) declares no static moreHint fallback`).toBeTruthy();
    }
  });

  it('the MCP static hint never guesses a parameter name — the arguments belong to the SERVER schema, not this file', () => {
    // mcp-tools.ts passes schemas through unvalidated, so its hint must name no parameter.
    const tools = mcpToolsFor(fakeServer(['search_threads']));
    for (const tool of tools) {
      expect(tool.moreHint).not.toMatch(/\boffset\b|\blimit\b/);
    }
  });
});

// -----------------------------------------------------------------------
// Native tool schemas REJECT unknown parameters (zod would silently drop them), including
// Skill, Task and ModelSearch. MCP tools are deliberately passthrough: the server is the
// authority.
describe('native tool schemas reject unknown parameters (D-2)', () => {
  const runtimeTools = [
    createSkillTool({ list: () => [{ id: 'x', description: 'd' }], load: () => { throw new Error('unused'); } }),
    createTaskTool({ list: () => [], get: () => undefined } as any),
    ModelSearchTool,
  ];

  it('every CORE_TOOL and runtime-attached native tool rejects an unrecognized key', () => {
    for (const tool of [...CORE_TOOLS, ...runtimeTools]) {
      const r = tool.inputSchema.safeParse({ __not_a_real_parameter__: true });
      expect(r.success, `${tool.name} silently accepted an unknown parameter`).toBe(false);
      const codes = r.success ? [] : r.error.issues.map((i) => i.code);
      expect(codes, `${tool.name} did not report the unknown key as unrecognized_keys`).toContain('unrecognized_keys');
    }
  });

  it('MCP-derived tools stay permissive — the server validates its own arguments', () => {
    const tools = mcpToolsFor({
      id: 'srv', label: 'Srv',
      tools: [{ name: 'do_thing', description: 'd', inputSchema: { type: 'object' } }],
      call: async () => ({ text: '', isError: false }),
    } as any);
    for (const tool of tools) {
      expect(tool.inputSchema.safeParse({ anything: 1 }).success, `${tool.name} must pass unknown keys through to the server`).toBe(true);
    }
  });

  it('Grep advertises the four ripgrep flags added for ledger G-7', () => {
    const params = Object.keys((GrepTool.inputSchema as any).shape);
    for (const p of ['ignore_case', 'literal', 'type', 'multiline']) {
      expect(params, `Grep schema is missing "${p}"`).toContain(p);
    }
  });
});
