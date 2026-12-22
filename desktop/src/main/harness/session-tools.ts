// The tools offered to the model: the preset's own, plus Skill, Task, browser and MCP ones matched to the current
// profile.
import { ai } from './ai-sdk';
import { log } from '../logger';
import type { CapabilityProfile } from './capability-profile';
import type { HarnessSessionOpts } from './harness-session';
import type { NativeTool } from './tools/types';
import { syncBrowserTools } from './tools/browser';
import { syncMediaTools } from './tools/media';
import { syncNotifyTool } from './tools/notify-user';
import { createSkillTool } from './tools/skill';
import { createTaskTool } from './tools/task';
import { ModelSearchTool } from './tools/model-search';
import { BUILTIN_ROSTER } from './specialists/registry';
import { createSkillCatalog, type SkillCatalog } from './skills/skill-catalog';
import { mcpToolsFor, estimateToolSchemaTokens } from './mcp/mcp-tools';
import type { ReadyServer } from './mcp/mcp-manager';
import { requestFixedTokens, APPROX_CHARS_PER_TOKEN } from './message-size';

export class SessionTools {
  readonly byName: Map<string, NativeTool>;
  // Servers the LAST build() left off for budget.
  dropped: string[] = [];
  // Only tools attached from MCP are removed by a re-sync, not ones merely named "mcp__*".
  private mcpToolNames = new Set<string>();
  /** What the last MCP sync was computed against (dirty check). */
  private mcpSyncedFor: { budget: number; servers: ReadyServer[] | undefined } | undefined;
  private sizing: Record<string, { description?: string; inputSchema?: unknown }> | null = null;

  /** `opts` is the session's own object (setMcpServers replaces a field on it); `profile` is read live. */
  constructor(private opts: HarnessSessionOpts, private profile: () => CapabilityProfile) {
    this.byName = new Map((opts.tools ?? []).map((t) => [t.name, t]));
  }

  /** The MCP server list changed: sync it again on the next build. */
  mcpChanged(): void { this.mcpSyncedFor = undefined; }

  /** The model changed: the last build's schemas no longer size a request. */
  forgetSizing(): void { this.sizing = null; }

  /** The skills the session is told about, also what the context panel lists. */
  scopedSkills(): SkillCatalog {
    const catalog = this.opts.skillCatalog ?? createSkillCatalog();
    const allow = this.opts.harness.skills;
    return allow
      ? { list: () => catalog.list().filter((s) => allow.includes(s.id)), load: (id) => catalog.load(id), scopeOf: catalog.scopeOf ? (id) => catalog.scopeOf?.(id) : undefined }
      : catalog;
  }

  /** The Skill tool follows the current profile, re-checked per build because a model switch changes it. Its listing
   *  costs prompt space on every turn. */
  private syncSkillTool(): void {
    const wanted = this.profile().exposeSkillCatalog;
    if (!wanted) { this.byName.delete('Skill'); return; }
    if (this.byName.has('Skill')) return;

    const scoped = this.scopedSkills();

    // No skills, no tool, or the model invents an id.
    if (scoped.list().length === 0) return;
    // Same budget as /name.
    this.byName.set('Skill', createSkillTool(scoped, this.profile().injectionBudgetTokens * 4));
  }

  /** Task and ModelSearch need profile.canDelegate and a non-helper session (no depth 2); re-checked per build. */
  private syncTaskTool(): void {
    const wanted = this.profile().canDelegate && !this.opts.isSpecialistChild;
    if (!wanted) { this.byName.delete('Task'); this.byName.delete('ModelSearch'); return; }
    // Rebuilt every turn so new specialist files show up. The live roster can change mid-turn; a removed id is refused
    // by task.ts.
    this.byName.set('Task', createTaskTool(this.opts.specialistRoster ?? BUILTIN_ROSTER, this.opts.cwd));
    if (!this.byName.has('ModelSearch')) this.byName.set('ModelSearch', ModelSearchTool);
  }

  /** Whole servers in registry order, stopping at the first over budget. Rebuilt only when budget or the server array
   *  changes. */
  private syncMcpTools(): void {
    const rawServers = this.opts.mcpServers;
    const budget = this.profile().mcpToolBudgetTokens;
    // Compare rawServers: a fresh `[]` default would never equal itself.
    if (this.mcpSyncedFor && this.mcpSyncedFor.budget === budget && this.mcpSyncedFor.servers === rawServers) return;
    this.mcpSyncedFor = { budget, servers: rawServers };

    for (const name of this.mcpToolNames) this.byName.delete(name);
    this.mcpToolNames.clear();
    const servers = rawServers ?? [];
    this.dropped = [];
    let spent = 0;
    for (let i = 0; i < servers.length; i++) {
      const server = servers[i];
      const tools = mcpToolsFor(server);
      const cost = estimateToolSchemaTokens(tools);
      if (spent + cost > this.profile().mcpToolBudgetTokens) {
        // The whole tail is dropped, so list all of it.
        this.dropped = servers.slice(i).map((s) => s.id);
        log('WARN', 'HarnessSession', 'MCP server(s) dropped from this session — over the tool budget', {
          sessionId: this.opts.sessionId, droppedServerIds: this.dropped, mcpToolBudgetTokens: this.profile().mcpToolBudgetTokens,
        });
        break;
      }
      spent += cost;
      for (const t of tools) { this.byName.set(t.name, t); this.mcpToolNames.add(t.name); }
    }
  }

  /** No `execute`: the SDK only reports tool calls, and we own the loop. */
  build(): Record<string, any> {
    // A tool-less model gets no schema, or it emits broken calls.
    if (!this.profile().supportsTools) { this.dropped = []; this.sizing = {}; return {}; }
    this.syncSkillTool();
    this.syncTaskTool();
    const fullSession = !this.opts.isSpecialistChild && this.profile().maxToolPresentation !== 'simplified';
    syncBrowserTools(this.byName, !!this.opts.toolServices?.browser && fullSession);
    syncNotifyTool(this.byName, !this.opts.isSpecialistChild && this.profile().runsHere === false);
    syncMediaTools(this.byName, !!this.opts.toolServices?.media && fullSession);
    this.syncMcpTools();
    // Small models get shorter wording, same tools.
    const simplified = this.profile().maxToolPresentation === 'simplified';
    const out: Record<string, any> = {};
    for (const t of this.byName.values()) {
      const schema = t.rawInputSchema ? ai().jsonSchema(t.rawInputSchema as any) : ai().zodSchema(t.inputSchema);
      const full = t.descriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.description;
      // Keep the vision wording in the short form too, or a small vision model never learns Read handles images.
      const shortDesc = t.shortDescriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.shortDescription ?? full;
      out[t.name] = ai().tool({ description: simplified ? shortDesc : full, inputSchema: schema });
    }
    this.sizing = out;
    return out;
  }

  /** Chars/4 estimate of system prompt and tool schemas, used when the provider reports no usage. Schemas ride every
   *  request. */
  fixedCost(systemText: string): number {
    return this.sizing
      ? requestFixedTokens(systemText, this.sizing)
      : Math.ceil(systemText.length / APPROX_CHARS_PER_TOKEN)
        + (this.profile().supportsTools ? estimateToolSchemaTokens([...this.byName.values()]) : 0);
  }

  /** What a request's sizing depends on, so a measured reading is never reused under different tools. */
  signature(): unknown {
    return this.sizing ? Object.entries(this.sizing).map(([name, t]) =>
      [name, t.description, (t.inputSchema as { jsonSchema?: unknown })?.jsonSchema ?? t.inputSchema])
      : this.profile().supportsTools && [...this.byName.values()].map(t =>
        [t.name, t.description, t.rawInputSchema ?? null, String(t.inputSchema)]);
  }
}
