// What "Always allow" can offer for one request. Each choice carries the answer it sends: a selector the computer
// works the rule out from, never a rule written here.
import { AGY_NO_SITE_CHOICE, agyGrantOptions } from '../../../shared/agy-grant-options';
import { bashGrantOptions } from '../../../shared/bash-grant-shapes';
import { offeredUpdates } from '../../../shared/cc-permission-updates';
import { editGrantChoices, isFileEditTool } from '../../../shared/edit-grants';
import type { PermissionRule } from '../../../shared/permission-types';
import type { FloorStop } from '../../../shared/types';

/** The native broker reads "always" from any non-empty list. */
const NATIVE_ALWAYS_ALLOW = 'native:always-allow';

export interface AlwaysChoice {
  id: string;
  label: string;
  limits: string;
  /** The short menu entry, over `parts` or `short`. */
  menu?: string;
  short?: string;
  /** What will be remembered, one line each. */
  parts?: string[];
  /** A lone choice: the confirm card's title, the button when it is not "Always allow", and what it covers. */
  question?: string;
  button?: string;
  covers?: string;
  decision: object;
}

export function alwaysChoices({ isNative, suggestions, command, filePath, toolName, chainsHonoured, specialistName, external, floorStop, stopped, folderName }: {
  isNative: boolean; suggestions?: string[]; command?: string; filePath?: string; toolName?: string; chainsHonoured?: boolean;
  specialistName?: string; external?: boolean; floorStop?: FloorStop; folderName?: string;
  /** Full auto stopped here: an answer for the whole chat would not get past that stop. */
  stopped?: boolean;
}): AlwaysChoice[] {
  // Antigravity: main sends this marker only for a request it can remember (main/agy/grants.ts).
  const agy = suggestions?.[0] === 'agy:always-allow';
  const allow = { decision: { behavior: 'allow' } };
  const where = folderName ? ` in ${folderName}` : ' in this project';

  if (!isNative && !agy) {
    const updates = offeredUpdates(suggestions);
    if (updates.length === 0) return [];
    const covers = claudeRules(updates);
    // Claude Code's own name for this offer. "Always" would promise more: it ends with the chat.
    const edits = updates.some(isAcceptEdits) && !updates.some((u) => (u as { type?: unknown }).type === 'addRules');
    const button = edits ? 'Allow all edits' : 'Always allow';
    return [{ id: 'cc', label: button, button, limits: covers, question: edits ? 'Allow all edits?' : 'Always allow this?', covers: `${button} covers ${covers}.`, decision: { ...allow, updatedPermissions: updates } }];
  }

  const marker = agy ? [suggestions![0]] : [NATIVE_ALWAYS_ALLOW];
  const pick = (scope: string) => ({ ...allow, updatedPermissions: marker, grantScope: scope });

  if (typeof command === 'string') {
    const options = agy ? agyGrantOptions(command, !suggestions?.includes(AGY_NO_SITE_CHOICE))
      : bashGrantOptions(command, { chains: chainsHonoured === true, sites: chainsHonoured !== false });
    return options.map((o) => {
      const exact = o.scope === 'exact';
      return {
        id: o.scope, label: exact ? 'This exact command' : o.label, limits: o.limits, parts: o.parts,
        menu: exact ? 'Always, this command' : `Always, ${o.label.replace(/^Always allow /, '').replace(/^[AE](?=ny|ach)/, (c) => c.toLowerCase())}`,
        short: exact ? command : o.parts ? undefined : wideWords(o.rule),
        question: exact ? `Always allow this exact command${where}?` : /^Always allow/.test(o.label) ? `${o.label}${where}?` : undefined,
        covers: `Always allow covers ${exact ? 'this exact command' : o.label.replace(/^Always allow /, '')}${where}. ${o.limits}`,
        decision: pick(o.scope),
      };
    });
  }
  if (isFileEditTool(toolName) && typeof filePath === 'string') {
    if (external || floorStop) return [];
    const forChat: AlwaysChoice[] = isNative && !specialistName && !stopped
      ? [{ id: 'chat', label: 'Allow for this chat', limits: 'Edits in this project until the chat ends.', menu: 'Edits in this chat', short: 'Any file in this project', decision: { ...allow, allowEditsForChat: true } }]
      : [];
    const saved = editGrantChoices(filePath).map((o) => ({ id: o.scope, label: o.label, limits: o.limits, menu: o.scope === 'exact' ? 'Always, this file' : `Always, ${o.label.replace(/^F/, 'f')}`, short: o.scope === 'exact' ? filePath : 'Not its sub-folders', decision: pick(o.scope) }));
    if (forChat.length + saved.length > 0) return [...forChat, ...saved];
  }
  return [{ id: 'exact', label: 'Always allow', limits: '', covers: toolName === 'WebFetch' ? `Always allow covers it${where}.` : '', decision: pick('exact') }];
}

/** A saved command pattern as the menu shows it: `npm run …`. */
function wideWords(rule: PermissionRule): string | undefined {
  return rule.match === 'download-host' ? undefined : rule.pattern?.replace(/\s*\*$/, ' …');
}

/** What one of Claude Code's rules lets through. */
function claudeRule(toolName: unknown, content: unknown): string {
  const rule = typeof content === 'string' ? content : '';
  const tool = typeof toolName === 'string' ? toolName.replace(/^mcp__(.+?)__/, '$1: ') : 'this';
  if (!rule) return `every use of ${tool}`;
  if (tool === 'Bash' || tool === 'PowerShell') {
    const start = /^(.*?)(?::\*| \*)$/.exec(rule)?.[1];
    return start ? `commands starting with “${start}”` : `“${rule}”`;
  }
  if (tool === 'Read') return `reading “${rule}”`;
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return `changing “${rule}”`;
  if (tool === 'WebFetch') return `visiting “${rule.replace(/^domain:/, '')}”`;
  return `${tool} for “${rule}”`;
}

const EDITS = 'changing, moving and deleting files';
const isAcceptEdits = (u: object) => (u as { type?: unknown; mode?: unknown }).type === 'setMode' && (u as { mode?: unknown }).mode === 'acceptEdits';

/** An offer can also take a rule away, or save one that blocks or asks. */
const ruleKind = (u: { type?: unknown; behavior?: unknown }) => (u.type === 'removeRules' ? 'forgetting the rule for ' : u.behavior === 'deny' ? 'blocking ' : u.behavior === 'ask' ? 'asking first about ' : '');

/** Claude Code's own offer in words, so a Yes to it is never wider than it reads. */
function claudeRules(updates: object[]): string {
  // Each part says how far it reaches: one offer can mix a chat-only folder with an every-project rule.
  const byPlace = new Map<string, Set<string>>();
  for (const u of updates as Array<{ type?: unknown; behavior?: unknown; mode?: unknown; rules?: unknown; directories?: unknown; destination?: unknown }>) {
    const place = u.destination === 'session' ? 'until this chat ends' : u.destination === 'userSettings' ? 'in every project' : 'in this project';
    const said = byPlace.get(place) ?? new Set<string>();
    byPlace.set(place, said);
    if (Array.isArray(u.rules)) for (const r of u.rules as Array<{ toolName?: unknown; ruleContent?: unknown }>) said.add(`${ruleKind(u)}${claudeRule(r?.toolName, r?.ruleContent)}`);
    // This mode also lets file commands (mkdir, mv, rm) through, which "edits" alone does not say.
    if (isAcceptEdits(u)) said.add(EDITS);
    else if (u.type === 'setMode') said.add(`switching this chat to Claude Code's “${String(u.mode)}” mode`);
    if (Array.isArray(u.directories)) for (const d of u.directories) if (typeof d === 'string') said.add(`${u.type === 'removeDirectories' ? 'no longer ' : ''}using files in ${d}`);
  }
  const list = (said: string[]) => {
    const edits = said.indexOf(EDITS);
    if (edits < 0 || said.length < 2) return said.join(', ');
    return `${EDITS}, and ${said.filter((s) => s !== EDITS).join(', ')}`;
  };
  return [...byPlace].map(([place, said]) => `${said.size ? list([...said]) : 'this'} ${place}`).join(', and ');
}
