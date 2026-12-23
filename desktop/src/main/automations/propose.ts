// propose.ts — the app's half of "the assistant proposes an automation" (pages-finish step 4; build plan
// decision 13). Both kinds of chat pass their steps through here; when one is the ProposeAutomation tool,
// the description is turned into a draft (shared/propose-automation.ts) and sent to the windows, where the
// "Check this automation" popup opens on it. Nothing is saved here.
//
// WHY from the chat's own record and not from the tool: the tool runs in two different places (the app's
// own loop, or a small program Claude Code starts) and neither can reach the screens; the record of the
// step reaches this process the same way from both.
import os from 'node:os';
import path from 'node:path';
import type { AutomationLink, AutomationSummary } from '../../shared/automation-types';
import type { PageSummary } from '../../shared/pages-types';
import type { TranscriptEvent } from '../../shared/types';
import { DEFAULT_AUTOMATION_MODEL, draftFromProposal, isProposeAutomationTool, proposalDraftId, type ProposalContext } from '../../shared/propose-automation';

export interface ProposalWatcherDeps {
  pages: () => Promise<PageSummary[]>;
  projects?: () => Promise<{ name: string; path: string }[]>;
  /** The model the chat runs on, or null when it is not known (the draft then starts on Claude Sonnet). */
  modelFor: (sessionId: string) => ProposalContext['model'] | null;
  /** Whether an automation with this id is already saved. */
  exists?: (id: string) => Promise<boolean>;
  /** Show the draft to the person. */
  show: (draft: AutomationSummary, sessionId: string) => void;
}

/** The page the assistant named: by the app's id, by the shorter id its page tools list ("money",
 *  "project:money"), or by its exact name. */
export function pageNamed(pages: readonly PageSummary[], key: unknown): AutomationLink | undefined {
  if (typeof key !== 'string' || !key.trim()) return undefined;
  const k = key.trim();
  const slug = k.replace(/^project:/, '');
  // WHY not the app's own pages: they have no folder or information for an automation to work on, and
  // "builtin:automations" would otherwise win over the person's own page called "automations".
  const own = pages.filter((x) => x.home.kind !== 'builtin');
  const p = own.find((x) => x.id === k) ?? own.find((x) => x.id.endsWith(`:${slug}`)) ?? own.find((x) => x.name === k);
  return p ? { kind: 'page', id: p.id, name: p.name, ...(p.icon ? { icon: p.icon } : {}) } : undefined;
}

/** The project holding a folder the automation may change files in, the closest one when several do. Never
 *  the home folder: everything is inside it, so the link would say nothing. */
export function projectSavedInto(projects: readonly { name: string; path: string }[], permissions: unknown): AutomationLink | undefined {
  const inside = (root: string, dir: string) => { const rel = path.relative(root, dir); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
  const home = os.homedir();
  for (const p of Array.isArray(permissions) ? permissions as { kind?: unknown; change?: unknown; folder?: unknown }[] : []) {
    if (p?.kind !== 'folder' || p.change !== true || typeof p.folder !== 'string') continue;
    const dir = p.folder.trim().replace(/^~(?=$|[\\/])/, home);
    if (!path.isAbsolute(dir)) continue;
    const hit = projects.filter((x) => path.resolve(x.path) !== path.resolve(home) && inside(x.path, dir)).sort((a, b) => b.path.length - a.path.length)[0];
    if (hit) return { kind: 'project', id: hit.path, name: hit.name };
  }
  return undefined;
}

/** Returns the function both chat streams call with every event. */
export function watchProposals(deps: ProposalWatcherDeps): (event: TranscriptEvent) => void {
  // A step can be reported more than once (a resend, a second window's replay); each is shown once.
  const seen = new Set<string>();
  return (event) => {
    if (event.type !== 'tool-use') return;
    const d = event.data as { toolUseId?: string; toolName?: string; toolInput?: unknown };
    if (!isProposeAutomationTool(d.toolName) || !d.toolUseId || seen.has(d.toolUseId)) return;
    seen.add(d.toolUseId);
    if (seen.size > 500) seen.delete(seen.values().next().value as string);
    void (async () => {
      const input = (d.toolInput ?? {}) as { page?: unknown; permissions?: unknown };
      const page = pageNamed(await deps.pages().catch(() => []), input.page); // benign: no page list means the proposal simply links no page
      const project = projectSavedInto(await deps.projects?.().catch(() => []) ?? [], input.permissions); // benign: no project list means the proposal simply links no project
      const r = draftFromProposal(d.toolInput, { id: proposalDraftId(d.toolUseId!, d.toolInput), model: deps.modelFor(event.sessionId) ?? DEFAULT_AUTOMATION_MODEL, ...(page ? { page } : {}), ...(project ? { project } : {}) });
      // An unusable proposal shows nothing: the assistant was already told what the tool needs by its
      // description, and a half-filled popup would ask the person to approve something nobody wrote.
      // WHY not one already saved: a reopened chat reports its old steps again, and Turn on would put the
      // first draft back over whatever the person has changed since.
      if (r.ok && !await deps.exists?.(r.draft.id).catch(() => false)) deps.show(r.draft, event.sessionId); // benign: an unreadable list only means the popup shows
    })();
  };
}
