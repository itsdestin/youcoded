// What "Always allow" can offer for one request. Each choice carries the answer it sends: a selector the computer
// works the rule out from, never a rule written here.
import { AGY_NO_SITE_CHOICE, agyGrantOptions } from '../../../shared/agy-grant-options';
import { bashGrantOptions } from '../../../shared/bash-grant-shapes';
import { rememberableUpdates } from '../../../shared/cc-permission-updates';
import { editGrantChoices, isFileEditTool } from '../../../shared/edit-grants';
import type { FloorStop } from '../../../shared/types';

/** The native broker reads "always" from any non-empty list. */
const NATIVE_ALWAYS_ALLOW = 'native:always-allow';

export interface AlwaysChoice {
  id: string;
  label: string;
  limits: string;
  /** What will be remembered, one line each. */
  parts?: string[];
  /** A lone choice: the confirm card's title, the button when it is not "Always allow", and what it covers. */
  question?: string;
  button?: string;
  covers?: string;
  decision: object;
}

export function alwaysChoices({ isNative, suggestions, command, filePath, toolName, chainsHonoured, specialistName, external, floorStop, folderName }: {
  isNative: boolean; suggestions?: string[]; command?: string; filePath?: string; toolName?: string; chainsHonoured?: boolean;
  specialistName?: string; external?: boolean; floorStop?: FloorStop; folderName?: string;
}): AlwaysChoice[] {
  // Antigravity: main sends this marker only for a request it can remember (main/agy/grants.ts).
  const agy = suggestions?.[0] === 'agy:always-allow';
  const allow = { decision: { behavior: 'allow' } };
  const where = folderName ? ` in ${folderName}` : ' in this project';

  if (!isNative && !agy) {
    const updates = rememberableUpdates(suggestions);
    if (updates.length === 0) return [];
    const covers = claudeRules(updates);
    return [{ id: 'cc', label: 'Always allow', limits: covers, covers: `Always allow covers ${covers}.`, decision: { ...allow, updatedPermissions: updates } }];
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
        question: exact ? `Always allow this exact command${where}?` : /^Always allow/.test(o.label) ? `${o.label}${where}?` : undefined,
        covers: `Always allow covers ${exact ? 'this exact command' : o.label.replace(/^Always allow /, '')}${where}. ${o.limits}`,
        decision: pick(o.scope),
      };
    });
  }
  if (isFileEditTool(toolName) && typeof filePath === 'string') {
    if (external || floorStop) return [];
    const forChat: AlwaysChoice[] = isNative && !specialistName
      ? [{ id: 'chat', label: 'Allow for this chat', limits: 'Edits in this project until the chat ends.', decision: { ...allow, allowEditsForChat: true } }]
      : [];
    const saved = editGrantChoices(filePath).map((o) => ({ id: o.scope, label: o.label, limits: o.limits, decision: pick(o.scope) }));
    if (forChat.length + saved.length > 0) return [...forChat, ...saved];
  }
  return [{ id: 'exact', label: 'Always allow', limits: '', covers: toolName === 'WebFetch' ? `Always allow covers it${where}.` : '', decision: pick('exact') }];
}

/** Claude Code's own offer in words, so a Yes to it is never wider than it reads. */
function claudeRules(updates: object[]): string {
  const said: string[] = [];
  let place = 'in this project';
  for (const u of updates as Array<{ type?: unknown; rules?: unknown; directories?: unknown; destination?: unknown }>) {
    if (u.destination === 'session') place = 'until this chat ends';
    else if (u.destination === 'userSettings') place = 'in every project';
    if (Array.isArray(u.rules)) {
      for (const r of u.rules as Array<{ toolName?: unknown; ruleContent?: unknown }>) {
        const rule = typeof r?.ruleContent === 'string' ? r.ruleContent : '';
        const tool = typeof r?.toolName === 'string' ? r.toolName.replace(/^mcp__(.+?)__/, '$1: ') : 'this';
        const start = /^(.*?)(?::\*| \*)$/.exec(rule)?.[1];
        said.push(start ? `commands starting with “${start}”` : rule ? `“${rule}”` : `every use of ${tool}`);
      }
    }
    if (Array.isArray(u.directories)) for (const d of u.directories) if (typeof d === 'string') said.push(`files in ${d}`);
  }
  return `${said.length ? [...new Set(said)].join(', ') : 'this'} ${place}`;
}
