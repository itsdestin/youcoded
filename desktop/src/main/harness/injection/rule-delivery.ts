import type { NativeTool } from '../tools/types';
import { parseToolArgs } from '../tool-args';
import { fitInjection } from './injection-budget';
import { fitRuleGroupDelivery } from './fit-rule-group';
import type { PathTrigger, TriggerIndex } from './path-triggers';

export interface PathCall { toolName: string; input: unknown }
const fullContent = (t: PathTrigger, budget: number) =>
  `<project-rule source="${t.source}">\n${fitInjection(t.body, budget, t.source).text}\n</project-rule>`;
// fitInjection may fit *only* a notice; that is not guidance for a later write.
const noticeOnly = (content: string) => /<project-rule source="[^"]*">\n\s*\[\.\.\.truncated/.test(content);

/** The file paths these calls name. Non-path tool subjects are never file paths. */
export function touchedPaths(calls: readonly PathCall[], byName: ReadonlyMap<string, NativeTool>, nonPath: ReadonlySet<string>): string[] {
  return calls.flatMap((call) => {
    const tool = nonPath.has(call.toolName) ? undefined : byName.get(call.toolName);
    const parsed = tool && parseToolArgs(tool, call.input);
    // benign: the call itself reports what is wrong with its input; it names no path here
    try { return (parsed?.success && tool!.permissionSubject(parsed.data)) || []; } catch { return []; }
  });
}

/** Post-read and pre-write selection share this subject check and exact-body dedupe. */
export function pendingRules(calls: readonly PathCall[], index: TriggerIndex | undefined,
  byName: ReadonlyMap<string, NativeTool>, budget: number, nonPath: ReadonlySet<string>,
  injected: Set<string>, retained: Set<string>): PathTrigger[] {
  if (!index) return [];
  const pending: PathTrigger[] = [];
  const seen = new Set<string>();
  for (const subject of touchedPaths(calls, byName, nonPath)) {
    for (const rule of index.match(subject)) {
      if (seen.has(rule.id) || injected.has(rule.id)) continue;
      seen.add(rule.id);
      const full = fullContent(rule, budget);
      if (retained.has(full) && !noticeOnly(full)) { injected.add(rule.id); continue; }
      pending.push(rule);
    }
  }
  // A resumed pre-write group may hold the bounded body, so compare exact content: a
  // changed body is delivered again.
  const bounded = fitRuleGroupDelivery(pending, budget);
  return pending.filter((rule, i) => {
    const content = bounded.contents[pending.length > 1 && bounded.contents.length === 1 ? 0 : i];
    if (!bounded.omitted.includes(rule.id) && content?.startsWith('<project-rule source=') && retained.has(content)) {
      injected.add(rule.id);
      return false;
    }
    return true;
  });
}

/** Publishes guidance once a paired tool result is committed; a partial rule counts
*  as delivered. A pre-write group always does, even as a "Read <file>" notice, or
*  every retry would hit the pre-write stop again. */
export function deliverRules(rules: readonly PathTrigger[], budget: number, bounded: boolean,
  injected: Set<string>, retained: Set<string>, append: (text: string) => void): void {
  const fitted = bounded ? fitRuleGroupDelivery(rules, budget) : null;
  const contents = fitted?.contents ?? rules.map(r => fullContent(r, budget));
  rules.forEach((rule, i) => {
    const content = contents[bounded && contents.length === 1 && rules.length > 1 ? 0 : i];
    if (!bounded && noticeOnly(content)) {
      if (content && !retained.has(content)) { retained.add(content); append(content); }
      return; // a notice-only Read leaves the one pre-write replan to happen
    }
    injected.add(rule.id);
    if (!content || retained.has(content)) return;
    retained.add(content);
    append(content);
  });
}
