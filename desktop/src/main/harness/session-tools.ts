// The tools offered to the model: the preset's plus Skill, Task, browser and MCP ones for the profile.
import { ai } from './ai-sdk';
import { log } from '../logger';
import type { CapabilityProfile } from './capability-profile';
import type { HarnessSessionOpts } from './harness-session';
import type { NativeTool } from './tools/types';
import { syncBrowserTools } from './tools/browser';
import { syncMediaTools } from './tools/media';
import { syncPlanTool } from './tools/exit-plan';
import { syncDocumentTool } from './tools/make-document';
import { syncNotifyTool } from './tools/notify-user';
import { syncLinkedAgentTool } from './tools/linked-agent';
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
  // Servers the last build() left off for budget.
  dropped: string[] = [];
  // Re-sync removes only these, not anything named "mcp__*".
  private mcpToolNames = new Set<string>();
  // What the last MCP sync was computed against.
  private mcpSyncedFor: { budget: number; servers: ReadyServer[] | undefined } | undefined;
  private sizing: Record<string, { description?: string; inputSchema?: unknown }> | null = null;

  // `opts` is the session's own object (setMcpServers replaces a field); `profile` is read live.
  constructor(private opts: HarnessSessionOpts, private profile: () => CapabilityProfile) {
    this.byName = new Map((opts.tools ?? []).filter((t) => !opts.blockedTools?.has(t.name)).map((t) => [t.name, t]));
  }

  // Re-sync on next build.
  mcpChanged(): void { this.mcpSyncedFor = undefined; }

  // Model changed: last build's schemas no longer size a request.
  forgetSizing(): void { this.sizing = null; }

  // Also what the context panel lists.
  scopedSkills(): SkillCatalog {
    const catalog = this.opts.skillCatalog ?? createSkillCatalog();
    const allow = this.opts.harness.skills;
    return allow
      ? { list: () => catalog.list().filter((s) => allow.includes(s.id)), load: (id) => catalog.load(id), scopeOf: catalog.scopeOf ? (id) => catalog.scopeOf?.(id) : undefined, refresh: catalog.refresh ? async () => { await catalog.refresh?.(); } : undefined }
      : catalog;
  }

  // Re-checked per build (model switch); its listing costs prompt space every turn.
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

  // Needs canDelegate and a non-helper session (no depth 2); re-checked per build.
  private syncTaskTool(): void {
    const wanted = this.profile().canDelegate && !this.opts.isSpecialistChild;
    if (!wanted) { this.byName.delete('Task'); this.byName.delete('ModelSearch'); return; }
    // Rebuilt each turn for new specialist files; task.ts refuses a removed id.
    this.byName.set('Task', createTaskTool(this.opts.specialistRoster ?? BUILTIN_ROSTER, this.opts.cwd));
    if (!this.byName.has('ModelSearch')) this.byName.set('ModelSearch', ModelSearchTool);
  }

  // Whole servers in registry order, stopping at the first over budget.
  private syncMcpTools(): void {
    const rawServers = this.opts.noConnectedServices ? undefined : this.opts.mcpServers;
    const budget = this.profile().mcpToolBudgetTokens;
    // Compare rawServers: a fresh `[]` default never equals itself.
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
        // The whole tail is dropped, so list it all.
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

  // The app's own, like the Browser's: outside the person's MCP servers and their budget. A helper has none, and
  // an automation's run (also a child) is given its own, limited to the pages it is linked to.
  private syncPageTools(on: boolean): void {
    const server = this.opts.toolServices?.pages?.server(this.opts.cwd);
    // Taken away again too: the chat may have switched to a small model since the last request.
    for (const t of server ? mcpToolsFor(server) : []) {
      if (on) this.byName.set(t.name, t);
      else this.byName.delete(t.name);
    }
  }

  // No `execute`: we own the loop.
  build(): Record<string, any> {
    // A tool-less model emits broken calls if given schemas.
    if (!this.profile().supportsTools) { this.dropped = []; this.sizing = {}; return {}; }
    this.syncSkillTool();
    this.syncTaskTool();
    const fullSession = !this.opts.isSpecialistChild && this.profile().maxToolPresentation !== 'simplified';
    syncBrowserTools(this.byName, !!this.opts.toolServices?.browser && fullSession);
    syncNotifyTool(this.byName, !this.opts.isSpecialistChild && this.profile().runsHere === false);
    syncMediaTools(this.byName, !!this.opts.toolServices?.media && fullSession);
    syncLinkedAgentTool(this.byName, this.opts.isSpecialistChild ? [] : this.opts.toolServices?.linkedAgents?.enabled() ?? []);
    // An assistant that may not write files may not make documents either.
    syncDocumentTool(this.byName, !!this.opts.toolServices?.documents && fullSession && this.byName.has('Write'));
    this.syncMcpTools();
    this.syncPageTools(!this.opts.isSpecialistChild && (this.profile().maxToolPresentation !== 'simplified' || !!this.opts.pageChat));
    syncPlanTool(this.byName, !this.opts.isSpecialistChild && !!this.opts.plan?.active());
    // Last, so nothing added above survives being switched off. A tool that is not here cannot be called either.
    for (const name of this.opts.blockedTools ?? []) this.byName.delete(name);
    // Small models get shorter wording.
    const simplified = this.profile().maxToolPresentation === 'simplified';
    const out: Record<string, any> = {};
    for (const t of this.byName.values()) {
      const schema = t.rawInputSchema ? ai().jsonSchema(t.rawInputSchema as any) : ai().zodSchema(t.inputSchema);
      const full = t.descriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.description;
      // Short form keeps vision wording, or a small vision model never learns Read handles images.
      const shortDesc = t.shortDescriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.shortDescription ?? full;
      out[t.name] = ai().tool({ description: simplified ? shortDesc : full, inputSchema: schema });
    }
    this.sizing = out;
    return out;
  }

  // Chars/4 estimate used when the provider reports no usage; schemas ride every request.
  fixedCost(systemText: string): number {
    return this.sizing
      ? requestFixedTokens(systemText, this.sizing)
      : Math.ceil(systemText.length / APPROX_CHARS_PER_TOKEN)
        + (this.profile().supportsTools ? estimateToolSchemaTokens([...this.byName.values()]) : 0);
  }

  // So a measured reading is never reused under different tools.
  signature(): unknown {
    return this.sizing ? Object.entries(this.sizing).map(([name, t]) =>
      [name, t.description, (t.inputSchema as { jsonSchema?: unknown })?.jsonSchema ?? t.inputSchema])
      : this.profile().supportsTools && [...this.byName.values()].map(t =>
        [t.name, t.description, t.rawInputSchema ?? null, String(t.inputSchema)]);
  }
}
