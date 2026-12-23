// Skill — load a named skill's instructions into the conversation.
//
// Claude Code loads a SKILL.md implicitly; the native harness exposes a skill as a
// tool whose OUTPUT is the instructions.
//
// NOT `interactive` on purpose: that flag skips guards AND the permission
// decision, and a skill's instructions can drive real side effects.
import { z } from 'zod';
import { defineTool, DEFAULT_CAPS } from './registry';
import { truncateOutput } from './truncate';
import type { NativeTool, ToolContext, ToolResultPayload } from './types';
import type { SkillCatalog } from '../skills/skill-catalog';

const schema = z.object({
  skill: z.string().describe("The id of the skill to load, exactly as listed in this tool's description."),
  // No `args` field: models used it to write status notes that were glued onto the
  // instructions. The user's own `/skill-name words` keeps its arguments
  // (skill-invocation.ts).
}).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped

type SkillArgs = z.infer<typeof schema>;

/** Exported so tests pin the exact text. */
export function alreadyLoadedNotice(id: string): string {
  return `The ${id} skill is already loaded earlier in this conversation and still applies. `
    + 'Keep following those instructions. Do not try to load it again.';
}

const DESC_HEAD = 300;
const DESC_TAIL = 200;

/** Cap a listed description at ~500 characters, keeping BOTH ends: trigger phrases
 *  sit at the end of long descriptions. */
export function clipDescription(desc: string): string {
  const d = desc.trim();
  if (d.length <= DESC_HEAD + DESC_TAIL) return d;
  const head = d.slice(0, DESC_HEAD).replace(/\s+\S*$/, '');
  const tail = d.slice(-DESC_TAIL).replace(/^\S*\s+/, '');
  return `${head} … ${tail}`;
}

/** `maxChars` is the session's injection budget: the flat 30,000-char default would
 *  let one skill fill a quarter of a small model's window. */
export function createSkillTool(catalog: SkillCatalog, maxChars?: number): NativeTool<SkillArgs> {
  // Snapshotted once: buildAiTools() reads these every turn.
  const installed = catalog.list();
  const caps = maxChars != null ? { maxChars } : DEFAULT_CAPS;

  return defineTool<SkillArgs>({
    caps,
    name: 'Skill',
    // The usage rules live here, not in the system prompt, because this tool comes
    // and goes with the model (exposeSkillCatalog) and the prompt is fixed.
    description:
      "Load a named skill's instructions and follow them. Load a skill only when the task clearly "
      + 'calls for what it covers, not because it is listed or loosely related. Once loaded, a skill '
      + "stays in effect for the rest of the conversation; don't load it again. Available skills:\n"
      + installed.map((s) => `- ${s.id}: ${clipDescription(s.description)}`).join('\n'),
    // Small local models: ids only.
    shortDescription: "Load a named skill's instructions. Skills: " + installed.map((s) => s.id).join(', '),
    inputSchema: schema,
    // The skill id is the permission subject, so a rule can allow one skill.
    permissionSubject: (a) => a.skill,
    // No way to read part of a SKILL.md, so the advice names only what this schema
    // has (pinned by tests/tool-registry-manifest.test.ts).
    moreHint: 'load a narrower or different skill instead, or ask the user to split this oversized SKILL.md into smaller skills',
    async execute(args: SkillArgs, ctx: ToolContext): Promise<ToolResultPayload> {
      try {
        let skill: ReturnType<SkillCatalog['load']>;
        try {
          skill = catalog.load(args.skill);
        } catch (err: any) {
          // Installed or written since the chat started. The tool's own list stays as sent, so the prompt is not re-read.
          if (err?.name !== 'SkillNotFound' || !catalog.refresh) throw err;
          await catalog.refresh();
          skill = catalog.load(args.skill);
        }
        // Repeat guard, keyed by the resolved id. The session forgets the set wherever
        // history is cut, like servedReads. Not isError: models retry errors.
        if (ctx.servedSkills?.has(skill.id)) {
          return { text: alreadyLoadedNotice(skill.id) };
        }
        const text = `<skill-instructions name="${skill.id}">\n${skill.body}\n</skill-instructions>`;
        // Only a WHOLE delivery counts as loaded: a truncated skill must never be
        // vouched for as "already loaded".
        if (!truncateOutput(text, caps).truncated) ctx.servedSkills?.add(skill.id);
        return { text };
      } catch (err: any) {
        // Returned, not thrown: defineTool would bury the useful part (the list of
        // skills that exist).
        return { text: err?.message ?? String(err), isError: true };
      }
    },
  });
}
