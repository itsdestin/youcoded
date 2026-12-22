// The tools a session offers its model: the preset's own, plus Skill, Task, browser and MCP ones added or withheld to
// match the current profile.
import { ai } from './ai-sdk';
import { log } from '../logger';
import type { CapabilityProfile } from './capability-profile';
import type { HarnessSessionOpts } from './harness-session';
import type { NativeTool } from './tools/types';
import { syncBrowserTools } from './tools/browser';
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
  // Ids of MCP servers left off the LAST build()() pass for budget reasons
  // — recomputed every call, so a UI reading this after build()
  // always sees the CURRENT reason, not a stale one from a prior model/binding.
  dropped: string[] = [];
  // Tool names CURRENTLY attached by syncMcpTools (not merely name-prefixed
  // "mcp__*") — tracked rather than pattern-matched so a tool that HAPPENS to
  // be named like an MCP tool but was placed in toolByName some other way
  // (e.g. harness-raw-schema.test.ts injects one directly via `extraTools` to
  // test schema passthrough in isolation, with opts.mcpServers empty) is never
  // touched by this sync. Only opts.mcpServers is this method's domain.
  // (Fix pass 1 / Finding 5: moved up here with the rest of the Task 6 MCP
  // fields — it was declared mid-class, between unrelated methods.)
  private mcpToolNames = new Set<string>();
  /** Fix pass 1 / Finding 4: the (budget, servers-array-identity) pair
   *  syncMcpTools last computed itself against — its cheap dirty-check. undefined
   *  until the first sync runs. See syncMcpTools' header for why this exists. */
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

  /** Add or remove the Skill tool to match the CURRENT profile (M3 item 1).
   *  Skill is the one conditional tool: its description lists every offered
   *  skill's id and one-liner, and that rides the schema on every turn, so a
   *  small window cannot afford it. Those sessions still reach skills through
   *  the user-invoked /skill-name path.
   *
   *  Run per buildAiTools rather than once in the constructor because
   *  setBinding() re-resolves the profile on a model swap: a tool attached under
   *  a 128k model must come back OFF when the user switches to an 8k one, and
   *  back on when they switch back. The has()/delete() pair makes both
   *  directions idempotent, so the filesystem scan happens once per attachment,
   *  not once per turn.
   */
  /** The skills this session may be told about: the catalog, narrowed by the
   *  preset's own allowlist.
   *
   *  Split out of syncSkillTool (2026-09-10) so the session-context panel lists
   *  the SAME set the model is offered. Deriving it a second time in the host
   *  would drift the moment a preset changed its allowlist, and the panel exists
   *  precisely to be trusted about what the assistant was given. */
  scopedSkills(): SkillCatalog {
    const catalog = this.opts.skillCatalog ?? createSkillCatalog();
    const allow = this.opts.harness.skills;
    // Per-preset allowlist (the manifest's `skills` field, dead until now):
    // Assistant may offer fewer skills than Coder. load() stays unscoped — an
    // allowlist decides what the model is TOLD about, and a request for anything
    // outside it can't arrive because it was never advertised.
    return allow
      ? { list: () => catalog.list().filter((s) => allow.includes(s.id)), load: (id) => catalog.load(id), scopeOf: catalog.scopeOf ? (id) => catalog.scopeOf?.(id) : undefined }
      : catalog;
  }

  private syncSkillTool(): void {
    const wanted = this.profile().exposeSkillCatalog;
    if (!wanted) { this.byName.delete('Skill'); return; }
    if (this.byName.has('Skill')) return;

    const scoped = this.scopedSkills();

    // No offerable skills → no tool. A catalog that lists nothing still reads as
    // "you may load a skill", which invites the model to invent an id and burn a
    // step discovering it doesn't exist.
    if (scoped.list().length === 0) return;
    // Same budget the /name route uses, so one skill is one size however it was reached.
    this.byName.set('Skill', createSkillTool(scoped, this.profile().injectionBudgetTokens * 4));
  }

  /** Add or remove the Task tool — and, since Task 14, ModelSearch alongside
   *  it — to match the CURRENT profile + session kind.
   *
   *  Two independent gates, BOTH required:
   *   - profile.canDelegate: a weak/unverified orchestrator serial-collapses
   *     delegated work instead of actually parallelizing it — see
   *     capability-profile.ts's own WHY comment on the field.
   *   - !opts.isSpecialistChild: belt-and-suspenders against depth-2
   *     delegation (see isSpecialistChild's own comment on HarnessSessionOpts).
   *
   *  ModelSearch rides the IDENTICAL gate and never attaches alone: it exists
   *  to name a specific model for a Task delegation, so a session that
   *  cannot delegate has nothing for it to do.
   *
   *  Run per buildAiTools (not once in the constructor), same reason
   *  syncSkillTool is: setBinding() re-resolves the profile on a model swap,
   *  so Task must come back OFF when a session swaps down to a weak local
   *  model and back ON when it swaps back up. The has()/delete() pair keeps
   *  both directions idempotent.
   */
  private syncTaskTool(): void {
    const wanted = this.profile().canDelegate && !this.opts.isSpecialistChild;
    if (!wanted) { this.byName.delete('Task'); this.byName.delete('ModelSearch'); return; }
    // Task 4: Task is rebuilt UNCONDITIONALLY every turn (no
    // has()-guard, unlike ModelSearch below) — it has to be, since the
    // in-memory specialist catalog can change between turns (a file dropped
    // into a specialists folder) and this is the one place that shows up in
    // what the model reads. An UNCHANGED roster produces an identical
    // description string, so this costs nothing extra in the prompt cache;
    // a changed one produces a new one, with no version counter anywhere
    // that could drift out of sync with reality.
    //
    // WHY this comment was rewritten: the description string IS frozen for
    // the turn (buildAiTools only runs at the start of a turn), but the
    // roster it describes is NOT. `roster.resolve()`/`roster.list()`
    // (catalog.ts) read the catalog's in-memory state at CALL time, not at
    // buildAiTools time — and that state can change mid-turn: the renderer
    // calls `specialists:list`, which calls `specialistCatalog.reload()`,
    // on every hire-card mount and every Settings open, and the catalog
    // instance is shared across the host, the IPC handler, and the WS case.
    // So a model can read a description listing specialist X, then have its
    // `Task` call for X resolve against a roster where X was just removed.
    // This is safe, not merely tidy: an id that vanished from the live
    // roster falls back to `roster.resolve()` returning undefined, which
    // `task.ts` refuses outright ("Unknown specialist...") before doing
    // anything else — it never reaches a stale permission grant, because the
    // permission subject for an unresolved Task call is a bare path that
    // cannot match any remembered Task rule (see harness-session.ts's own
    // comment on Task's subject, above). Nothing here should be read as "the
    // roster is stable for the turn" — it isn't.
    this.byName.set('Task', createTaskTool(this.opts.specialistRoster ?? BUILTIN_ROSTER, this.opts.cwd));
    if (!this.byName.has('ModelSearch')) this.byName.set('ModelSearch', ModelSearchTool);
  }

  /** Attach WHOLE servers in registry order; the first over-budget server ends
   *  the walk, so the user controls the kept prefix by ordering the registry.
   *  Partial servers let the model plan against a capability it cannot finish.
   *  WHY budget + array identity: ordinary turns must not rebuild schemas and
   *  closures. Model switches may change the budget; startup attachment supplies
   *  a new array before any turn is admitted. Re-sync removes only its own tools.
   *  Guards: mcp-gating.test.ts (whole-server prefix, re-gating and dirty check). */
  private syncMcpTools(): void {
    const rawServers = this.opts.mcpServers;
    const budget = this.profile().mcpToolBudgetTokens;
    // Nothing this method reads has changed since the last sync — skip the
    // teardown/rebuild entirely. `rawServers` (not `servers` below) is the
    // comparison target: defaulting to `[]` here would allocate a NEW empty
    // array on every undefined-mcpServers call, which would never compare
    // equal to itself and defeat the whole point of the check.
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
        // Everything from HERE ON is dropped (see header) — not just this one
        // server — so the recorded list must cover the whole remaining tail,
        // or the UI would under-report what the user actually lost.
        this.dropped = servers.slice(i).map((s) => s.id);
        // Fix (Finding 5): droppedMcpServers has had zero non-test consumers
        // since it was written — a UI reading it is still a later task, but
        // until one exists this is the ONLY place a dropped-for-budget server
        // is observable at all. One line naming the whole dropped tail.
        log('WARN', 'HarnessSession', 'MCP server(s) dropped from this session — over the tool budget', {
          sessionId: this.opts.sessionId, droppedServerIds: this.dropped, mcpToolBudgetTokens: this.profile().mcpToolBudgetTokens,
        });
        break;
      }
      spent += cost;
      for (const t of tools) { this.byName.set(t.name, t); this.mcpToolNames.add(t.name); }
    }
  }

  /** NativeTool → ai `tool({description, inputSchema})` WITHOUT execute, keyed by
   *  name. No execute => the SDK emits 'tool-call' parts and finishes with
   *  'tool-calls' WITHOUT looping (verified ai@7 contract) — WE own the loop. */
  build(): Record<string, any> {
    // Plain-chat model (profile.supportsTools === false): attach NO tools so the
    // SDK never sends a tool schema. WHY: a small local model the registry marks
    // tool-less would otherwise emit malformed tool-calls we can't honor. Also
    // clear any stale drop list from a PRIOR (tool-capable) binding — "no tools
    // at all" is a different reason than "dropped for budget", and leaving the
    // old list around would misreport why MCP servers are unavailable.
    if (!this.profile().supportsTools) { this.dropped = []; this.sizing = {}; return {}; }
    this.syncSkillTool();
    this.syncTaskTool();
    syncBrowserTools(this.byName, !!this.opts.toolServices?.browser && !this.opts.isSpecialistChild && this.profile().maxToolPresentation !== 'simplified');
    this.syncMcpTools();
    // Simplified presentation: small local models get each tool's
    // compact shortDescription (falling back to the full description when a tool
    // defines none) so the schema stays small enough for a weak model to follow.
    // The tool SET is identical either way — we only shrink the wording.
    const simplified = this.profile().maxToolPresentation === 'simplified';
    const out: Record<string, any> = {};
    for (const t of this.byName.values()) {
      // MCP tools carry the server's own JSON Schema; everything else is zod.
      const schema = t.rawInputSchema ? ai().jsonSchema(t.rawInputSchema as any) : ai().zodSchema(t.inputSchema);
      // descriptionFor lets a tool vary its wording by capability (Read + vision).
      // Simplified presentation still wins for small local models — shortDescription
      // stays the schema-size escape hatch.
      const full = t.descriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.description;
      // Fix (2026-08-11 review): the simplified branch used to drop straight to the
      // static shortDescription, discarding the vision-aware wording above. That
      // silently reopened the Roo Code #10440 gap for exactly the tier — small
      // local models — simplified presentation targets: a vision model never told
      // Read handles images never tries. shortDescriptionFor mirrors descriptionFor
      // at short-text length; only falls through to the static text/full when a
      // tool doesn't define one (or the model has no vision).
      const shortDesc = t.shortDescriptionFor?.({ supportsVision: this.profile().supportsVision }) ?? t.shortDescription ?? full;
      out[t.name] = ai().tool({ description: simplified ? shortDesc : full, inputSchema: schema });
    }
    this.sizing = out;
    return out;
  }

  /** Chars/4 estimate of everything the model currently holds — system prompt,
   *  the attached tool schemas, and the whole history. ONLY a fallback for when
   *  the provider reports no usage; a measured prompt-token count is always
   *  preferred.
   *
   *  Fix (2026-09-16): the tool schemas were missing. They ride EVERY request —
   *  the full CORE_TOOLS suite plus whatever MCP tools are attached — and this
   *  class already prices them elsewhere (syncMcpTools budgets servers with the
   *  same estimator), so leaving them out was an omission, not a simplification.
   *  It mattered in the two places this estimate is the ANSWER rather than a
   *  budget: the turn-complete fallback for a provider that reports no prompt
   *  tokens (small local servers — the smallest windows, where being optimistic
   *  hurts most), and the occupancy left after a /clear, which is the system
   *  prompt and the tool schemas and nothing else. */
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
