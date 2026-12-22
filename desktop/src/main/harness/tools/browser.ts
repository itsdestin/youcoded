// The Browser tools for NATIVE sessions: thin adapters, so native and Claude Code
// sessions get identical results. syncBrowserTools attaches them (desktop only).
// No permissionSubject: the Browser asks with its own card.
import { BROWSER_TOOL_NAMES, BROWSER_TOOL_SPECS, type BrowserToolName } from '../../assistant-browser/browser-tool-specs';
import { defineTool } from './registry';
import type { NativeTool } from './types';

/** The pipeline's 30k cap is a safety net over the Browser's 24k outline cap. */
const MORE_HINT = 'call BrowserSnapshot with the `from` position the result names to read the rest of the page';

function makeTool(name: BrowserToolName): NativeTool {
  const spec = BROWSER_TOOL_SPECS[name];
  return defineTool({
    name,
    description: spec.description,
    shortDescription: spec.shortDescription,
    inputSchema: spec.schema as NativeTool['inputSchema'],
    moreHint: MORE_HINT,
    permissionSubject: () => undefined,
    async execute(args, ctx) {
      const browser = ctx.services?.browser;
      if (!browser) return { text: 'The browser isn\'t available in this session.', isError: true };
      const r = await browser.callTool(ctx.sessionId, name, args, { signal: ctx.signal, vision: ctx.supportsVision ?? false });
      return {
        text: r.text,
        ...(r.isError ? { isError: true } : {}),
        ...(r.imagePath ? { images: [r.imagePath], imageLabels: ['Browser screenshot'] } : {}),
      };
    },
  });
}

/** Add or remove the Browser tools. `wanted` (session-tools.ts build()): the host
 *  injected `services.browser`, not a specialist child (they share the parent's
 *  tabs), and not a simplified small-model profile. Idempotent; run per build. */
export function syncBrowserTools(toolByName: Map<string, NativeTool>, wanted: boolean): void {
  for (const t of browserTools()) {
    if (!wanted) toolByName.delete(t.name);
    else if (!toolByName.has(t.name)) toolByName.set(t.name, t);
  }
}

let built: NativeTool[] | null = null;

/** One instance per tool for the process (they hold no per-session state). */
export function browserTools(): NativeTool[] {
  if (!built) built = BROWSER_TOOL_NAMES.map(makeTool);
  return built;
}
