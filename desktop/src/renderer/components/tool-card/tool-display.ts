// The words a tool card's header shows: a label and a short detail per tool.
import { browserToolOf } from '../../../shared/browser-types';
import { browserToolDisplay } from '../browser/browser-tool-display';
import { ToolCallState } from '../../../shared/types';
import { asString } from '../../utils/tool-input';
import { managementDisplay } from '../management-labels';
// Same parser ToolBody uses to pick the card body, so header and body agree.
import { describeChatsearchCall, COPY } from '../../../shared/chatsearch-refs';
import { CLAUDE_CODE_LINK_TOOL, SEND_USER_LINK_TOOL } from '../../../shared/send-user-link';
import { linkedAgentName } from '../../../shared/linked-agents';
import { CLAUDE_CODE_NOTIFY_TOOL, NOTIFY_USER_TOOL, notifyFieldsOf } from '../../../shared/notify-user';
import { isPartialRead, writeKindKey, toolActionLabel, toolRefusedLabel, toolWantLabel } from '../../utils/tool-group-summary';
import { didNotRun } from '../../utils/tool-outcome';
import { notRunKind } from '../../../shared/tool-result-words';
import { appToolDisplay } from '../../utils/app-tool-words';

export function basename(filepath: string): string {
  const parts = filepath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || parts[parts.length - 2] || filepath;
}

function titleCase(s: string): string {
  return s.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}


/**
 * Specialists 1c — what a Task card's header says. Kept out of the switch so
 * SubagentTimeline/tests can call it with the same context ToolCard resolves:
 * `ctx.title` is the child's minted name once the run record has landed;
 * `ctx.targetTitle`/`ctx.targetRunning` describe the OTHER child a `task_id`
 * management call names (steer / resume / stop read differently — the same
 * card copy for all three was the informed-consent gap in ROADMAP).
 */
function taskDisplay(
  input: Record<string, unknown>,
  ctx?: { title?: string; targetTitle?: string; targetRunning?: boolean; runStatus?: string; active?: boolean },
): { label: string; detail: string } {
  const taskId = asString(input.task_id);
  const prompt = asString(input.prompt);
  // Each management call has its own verb and tense, so checking on or noting a helper never reads as hiring one.
  // `active` undefined reads as the "-ing" form.
  const now = ctx?.active !== false;
  // `list: true` alone asks for the roster — nothing is hired.
  if (input.list === true && !taskId) {
    return { label: now ? 'Checking on specialists' : 'Checked on specialists', detail: '' };
  }
  if (taskId) {
    const who = ctx?.targetTitle || 'a specialist';
    if (input.interrupt === true) return { label: now ? `Stopping ${who}` : `Stopped ${who}`, detail: '' };
    // Running child → the prompt is a mid-course note; finished → a resume
    // with a fresh brief. Unknown (no record yet) reads as the neutral verb.
    const label = ctx?.targetRunning === true ? (now ? `Sending a note to ${who}` : `Sent a note to ${who}`)
      : ctx?.targetRunning === false ? (now ? `Resuming ${who}` : `Resumed ${who}`)
      : (now ? `Messaging ${who}` : `Messaged ${who}`);
    return { label, detail: prompt ? `· ${truncate(prompt.replace(/\n/g, ' '), 80)}` : '' };
  }
  const desc = asString(input.description);
  const agent = asString(input.agent) || 'specialist';
  const article = /^[aeiou]/i.test(agent) ? 'an' : 'a';
  const label = ctx?.title || `Hiring ${article} ${agent}`;
  // "· in the background" only while it is still there — a finished background
  // hire reads like any finished hire.
  const bg = input.background === true && (!ctx?.runStatus || ctx.runStatus === 'running') ? ' · in the background' : '';
  return { label: label + bg, detail: desc ? `· ${desc}` : '' };
}

/** The skill's name as English: the plugin namespace is stripped
 *  ("superpowers:brainstorming" → "brainstorming") so a card reads as a word,
 *  not a technical id. Shared by the single Skill card and StackedSkillsCard. */
export function skillBareName(input: Record<string, unknown>): string {
  const skill = asString(input.skill);
  return skill.includes(':') ? skill.split(':').slice(-1)[0] : skill;
}

/** "a and b" / "a, b and c" — with a repeat collapsed to "a ×2", the way a
 *  tool group summarises "Read, Grep ×2". */
export function joinSkillNames(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const parts = [...counts.entries()].map(([n, c]) => (c > 1 ? `${n} \u00d7${c}` : n));
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "Server: Action · first value" for a connected server's tool (`mcp__server__action`). */
export function mcpToolDisplay(toolName: string, input: Record<string, unknown>): { label: string; detail: string } {
  const parts = toolName.slice(5).split('__');
  const server = parts[0] ? titleCase(parts[0]) : toolName;
  const action = parts[1] ? titleCase(parts[1]) : '';
  // The most interesting input value is the detail.
  const value = Object.values(input).find((v): v is string => typeof v === 'string' && v.length > 0);
  return { label: action ? `${server}: ${action}` : server, detail: value ? `· ${truncate(value, 60)}` : '' };
}

// A tool's input can be any shape: read every field through asString, or a non-string crashes or draws "[object Object]".
export function friendlyToolDisplay(
  tool: ToolCallState,
  ctx?: { taskTargetTitle?: string; taskTargetRunning?: boolean; targetLabel?: string; peer?: { title?: string; delivery?: import('../../../shared/peer-delivery').PeerDeliveryState } },
): { label: string; detail: string } {
  const shown = describeCall(tool, ctx);
  // WHY: "Ran a command" over a command that was refused reads as if it ran.
  return didNotRun(tool) && !shown.label.startsWith("Didn't") ? { ...shown, label: toolRefusedLabel(tool.toolName) } : shown;
}

function describeCall(
  tool: ToolCallState,
  ctx?: Parameters<typeof friendlyToolDisplay>[1],
): { label: string; detail: string } {
  // The model is still GENERATING this call's arguments, so `input` is empty and
  // every per-tool detail line below would render blank. Show the argument
  // character count instead: it is the only thing on a preparing card that
  // CHANGES, and for Read/Write/Edit the preparing state is effectively the
  // card's whole visible life (execution is a synchronous fs call), so a static
  // card would sit unchanged for minutes and read as stuck.
  if (tool.preparing) {
    return {
      label: tool.toolName,
      detail: `preparing… ${(tool.preparingChars ?? 0).toLocaleString()} characters`,
    };
  }
  const { toolName, input } = tool;
  // Past tense once done, "-ing" while running, as the group verbs do; the file or command goes in the detail
  // line. awaiting-approval counts as active (it has not happened), and so does a Claude Code background run
  // after its call returned.
  const active = tool.status === 'running' || tool.status === 'awaiting-approval'
    || tool.ccBackground?.status === 'running';

  // The Browser: one wording for both session kinds ("BrowserAct" and "mcp__youcoded-browser-<id>__BrowserAct").
  const browserTool = browserToolOf(toolName);
  if (browserTool) return browserToolDisplay(browserTool, input, active);
  // Failed is its own state: the card says what did NOT happen.
  const failed = tool.status === 'failed';
  const notRun = failed ? notRunKind(tool.error) : null;
  // YouCoded's own comment and Pages tools, in every chat type's spelling (utils/app-tool-words.ts), before the generic MCP fallback.
  const own = appToolDisplay(toolName, input, active ? 'active' : failed ? 'failed' : 'done');
  if (own) return own;

  switch (toolName) {
    case 'Bash': {
      // Same helper ToolBody uses to pick the card, so header and body agree.
      const cs = describeChatsearchCall(tool);
      if (cs) return { label: cs.cmd === 'find' ? COPY.headerFind(cs.shortIds.length) : COPY.headerShow, detail: '' };
      // Fix: an object survives `(x as string) || ''` (objects are truthy), then
      // .trimStart() throws — crashing the whole Chat pane via its ErrorBoundary.
      const cmd = asString(input.command);
      const desc = asString(input.description);
      // G-1: "· in the background" only while the command is still there — a
      // finished background command reads like any finished command (same rule
      // as a background hire). CC cards keep their ⟳ mark.
      const bg = tool.shellRun
        ? (tool.shellRun.status === 'running' ? ' · in the background' : '')
        : tool.ccBackground
          ? (tool.ccBackground.status === 'running' ? ' ⟳' : '')
          : (input.run_in_background ? ' ⟳' : '');
      const label = toolActionLabel('Bash', active) + bg;
      // The model's own description reads better quoted than the raw shell
      // command — fall back to the command itself when there's no description.
      const detail = desc ? `· "${truncate(desc, 60)}"` : cmd ? `· ${truncate(cmd, 80)}` : '';
      return { label, detail };
    }

    // File names only: raw device paths are long; the expanded card has the full path.
    case 'Read': {
      const fp = asString(input.file_path);
      const label = isPartialRead(tool) ? 'Read part of a file' : toolActionLabel('Read', active);
      let detail = fp ? `· ${basename(fp)}` : '';
      const offset = typeof input.offset === 'number' ? input.offset : undefined;
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const pages = asString(input.pages);
      // WHY `- 1`: offset is the first line read and limit how many (Claude Code's and the native Read's meaning), so 1 and 300 are
      // lines 1-300; this said "1-301".
      if (offset != null && limit != null) {
        detail += ` lines ${offset}-${offset + limit - 1}`;
      } else if (offset != null) {
        detail += ` from line ${offset}`;
      } else if (limit != null) {
        detail += ` first ${limit} lines`;
      }
      if (pages) {
        detail += ` pages ${pages}`;
      }
      return { label, detail };
    }

    case 'SendUserFile': {
      // Files handed to the user. The chat renders these as the DeliverablesCard,
      // not a ToolCard; this label covers the gallery / buddy strip fallbacks.
      const raw = input.files;
      const files = Array.isArray(raw) ? raw.filter((f): f is string => typeof f === 'string') : [];
      const names = files.map(basename);
      return {
        // A non-array `files` (malformed input) must not read "Sent 0 files".
        label: files.length === 1 ? 'Sent a file' : files.length ? `Sent ${files.length} files` : 'Sent files',
        detail: names.length ? `· ${names.join(', ')}` : '',
      };
    }

    // Both spellings of a link delivery — the native tool and the Claude Code
    // MCP tool (shared/send-user-link.ts). Listed as explicit cases so neither
    // falls through to the generic `mcp__server__action` label below.
    case CLAUDE_CODE_LINK_TOOL:
    case SEND_USER_LINK_TOOL: {
      // Links handed to the user — same fallback-label treatment as
      // SendUserFile above (the chat renders these as DeliverablesCard tiles).
      const raw = input.links;
      const links = Array.isArray(raw)
        ? raw.map((l) => (l && typeof l === 'object' && typeof (l as Record<string, unknown>).url === 'string' ? ((l as Record<string, unknown>).url as string) : '')).filter(Boolean)
        : [];
      const labels = links.map((u) => { try { return new URL(u).host; } catch { return u; } });
      return {
        label: links.length === 1 ? 'Sent a link' : links.length ? `Sent ${links.length} links` : 'Sent links',
        detail: labels.length ? `· ${labels.join(', ')}` : '',
      };
    }

    // "Notify user" is not drawn in the chat; this title is for places that list every step.
    case CLAUDE_CODE_NOTIFY_TOOL: case NOTIFY_USER_TOOL: return { label: 'Notified you', detail: `· ${notifyFieldsOf(input).label}` };
    case 'Write': {
      const fp = asString(input.file_path);
      return {
        label: toolActionLabel(writeKindKey(tool), active, failed),
        detail: fp ? `· ${basename(fp)}` : '',
      };
    }

    case 'MakeDocument': {
      const fp = asString(input.file_path);
      return {
        label: toolActionLabel('Write', active, failed),
        detail: fp ? `· ${basename(fp)}` : '',
      };
    }

    case 'Edit': {
      const fp = asString(input.file_path);
      let detail = fp ? `· ${basename(fp)}` : '';
      const oldStr = asString(input.old_string);
      if (oldStr) {
        detail += ` ${truncate(oldStr.replace(/\n/g, '⏎'), 40)}`;
      }
      return {
        label: toolActionLabel('Edit', active, failed),
        detail,
      };
    }

    case 'Grep': {
      const pattern = asString(input.pattern);
      const label = toolActionLabel('Grep', active);
      // Validate each field before interpolating: a malformed glob/path/type renders "[object Object]" or crashes
      // basename().
      const glob = asString(input.glob);
      const grepPath = asString(input.path);
      const grepType = asString(input.type);
      let detail = pattern ? `· "${truncate(pattern, 30)}"` : '';
      if (glob) {
        detail += `${detail ? ' ' : '· '}in ${glob} files`;
      } else if (grepPath) {
        detail += `${detail ? ' ' : '· '}in ${basename(grepPath)}/`;
      } else if (grepType) {
        detail += `${detail ? ' ' : '· '}in .${grepType} files`;
      }
      return { label, detail };
    }

    case 'Glob': {
      const pattern = asString(input.pattern);
      const simplified = pattern.replace(/^\*\*\//, '');
      const label = toolActionLabel('Glob', active);
      // Fix: same hardening as Grep — a non-string path must not reach basename().
      const globPath = asString(input.path);
      let detail = pattern ? `· ${simplified} files` : '';
      if (globPath) {
        detail += `${detail ? ' ' : '· '}in ${basename(globPath)}/`;
      }
      return { label, detail };
    }

    // Native specialists (1c). Header reads as the hire — "Wren the Whistling
    // Worker · Run the release checklist" — once the run record names the
    // child; before that, "Hiring a worker". `task_id` calls read as the
    // management verb they are.
    case 'Task': {
      // Once the call has answered, ITS result says whether this was a note or a resume
      // (tools/task.ts: "Steer delivered to …" for a note) — the target's state NOW would
      // relabel an old note "Resumed" the moment the specialist later finished.
      const resp = tool.status === 'complete' ? (tool.response ?? '') : '';
      const targetRunning = resp ? resp.startsWith('Steer delivered') : ctx?.taskTargetRunning;
      // A hire stopped or refused before any helper existed must not read "Hiring".
      if (notRun && !tool.specialistRun && !input.task_id && input.list !== true) {
        const agent = asString(input.agent) || 'specialist';
        const desc = asString(input.description);
        return { label: `Didn't hire ${/^[aeiou]/i.test(agent) ? 'an' : 'a'} ${agent}`, detail: desc ? `· ${desc}` : '' };
      }
      return taskDisplay(input, {
        title: tool.specialistRun?.title,
        runStatus: tool.specialistRun?.status,
        targetTitle: ctx?.taskTargetTitle,
        targetRunning,
        active,
      });
    }

    // Claude Code's helper/background-task management and the native command checks: management-labels.ts.
    case 'SendMessage':
    case 'ListAgents':
    case 'TaskOutput':
    case 'TaskStop':
    case 'BashOutput':
    case 'KillShell':
    case 'Monitor':
    case 'ScheduleWakeup':
    case 'Workflow':
      return managementDisplay(tool, active, ctx?.targetLabel, ctx?.peer);

    case 'AskAgent': {
      const name = linkedAgentName(asString(input.agent));
      const desc = asString(input.description);
      return { label: active ? `Asking ${name}` : tool.status === 'failed' ? `Asked ${name}, which did not finish` : `Asked ${name}`, detail: desc ? `· ${desc}` : '' };
    }

    // One step of an outside agent, in its own words.
    case 'AgentStep': {
      const title = asString(input.title) || 'A step';
      const what = asString(input.command) || asString(input.path);
      return { label: truncate(title, 80), detail: what && !title.includes(what) ? `· ${truncate(what, 100)}` : '' };
    }

    case 'Agent': {
      const desc = asString(input.description);
      // ⟳ only while the helper is still out there — same rule as Bash above.
      const bg = tool.ccBackground
        ? (tool.ccBackground.status === 'running' && input.run_in_background ? ' ⟳' : '')
        : (input.run_in_background ? ' ⟳' : '');
      const label = desc ? `Agent: ${desc}` : 'Running a specialist';
      const subagentType = asString(input.subagent_type);
      const detail = subagentType ? `· ${subagentType}` : '';
      return { label: label + bg, detail };
    }

    case 'WebSearch': {
      const query = asString(input.query);
      return {
        label: toolActionLabel('WebSearch', active, failed),
        detail: query ? `· ${query}` : '',
      };
    }

    case 'WebFetch': {
      const url = asString(input.url);
      let domain = '';
      if (url) {
        try {
          domain = new URL(url).hostname;
        } catch {
          domain = url;
        }
      }
      return {
        label: toolActionLabel('WebFetch', active),
        detail: domain ? `· ${domain}` : '',
      };
    }

    case 'Skill': {
      const args = asString(input.args);
      // Past tense matches the post-launch state — by the time the card
      // renders, the skill has already been invoked.
      const bareName = skillBareName(input);
      return {
        label: bareName ? `Invoked skill: ${bareName}` : 'Invoked skill',
        detail: args ? `· ${args}` : '',
      };
    }

    case 'TodoWrite': {
      // A non-array todos (a truthy object) must never crash .filter()/.find().
      const raw = input.todos;
      const todos = Array.isArray(raw) ? raw : [];
      const isTodoItem = (t: unknown): t is Record<string, unknown> => !!t && typeof t === 'object';
      const total = todos.length;
      const doneCount = todos.filter((t) => isTodoItem(t) && t.status === 'completed').length;
      const inProgress = todos.find((t) => isTodoItem(t) && t.status === 'in_progress');
      const label = toolActionLabel('TodoWrite', active);
      let detail = '';
      if (total > 0) {
        if (inProgress) {
          const activeForm = asString((inProgress as Record<string, unknown>).activeForm)
            || asString((inProgress as Record<string, unknown>).content);
          detail = activeForm ? `· ${truncate(activeForm, 50)} (${doneCount}/${total})` : `· ${doneCount}/${total} done`;
        } else {
          detail = doneCount === total ? `· all ${total} done` : `· ${doneCount}/${total} done`;
        }
      }
      return { label, detail };
    }

    case 'TaskCreate': {
      const subject = asString(input.subject);
      return {
        label: subject ? `New task: ${truncate(subject, 50)}` : 'New task',
        detail: '',
      };
    }

    case 'TaskUpdate': {
      const status = input.status as string | undefined;
      let label: string;
      switch (status) {
        case 'completed':
          label = 'Task completed';
          break;
        case 'in_progress':
          label = 'Task started';
          break;
        case 'deleted':
          label = 'Task deleted';
          break;
        default:
          label = 'Updating task';
      }
      const taskId = asString(input.taskId);
      return { label, detail: taskId ? `· #${taskId}` : '' };
    }

    case 'AskUserQuestion': {
      // Show the first question's header/text as the tool label.
      // Fix: only accept string values — String(header) on a malformed object
      // input produced an "[object Object]" label.
      // P-18: read like every other card — short topic as the label, the
      // question itself as the "·" detail (Read shows "Reading X · path").
      // Header missing → plain "Question" so the detail still carries the text.
      const questions = input.questions as any[];
      const header = asString(questions?.[0]?.header);
      const question = asString(questions?.[0]?.question);
      return {
        label: header ? truncate(header, 40) : 'Question',
        detail: question ? `· ${truncate(question, 60)}` : '',
      };
    }

    case 'ExitPlanMode': {
      // Antigravity's plan has no buttons; an ordinary message answers it (agy/plan-file.ts).
      return { label: input.answerInChat === true ? 'Plan ready. Reply to approve it or ask for changes.' : 'Plan ready — would you like to proceed?', detail: '' };
    }

    // Native runtime budget gates — synthetic "tools" the harness raises as
    // permission asks (harness-session.ts). They have no real tool call; render
    // plain-language "Continue?" copy, NOT the raw internal name.
    case 'max_steps': {
      const steps = Number(input.steps) || 0;
      return {
        label: 'Continue?',
        detail: `· The assistant has taken ${steps} steps on this task without stopping`,
      };
    }

    case 'doom_loop': {
      const repeated = typeof input.repeated === 'string' ? input.repeated : '';
      return {
        label: 'Continue?',
        detail: repeated
          ? `· The assistant keeps repeating the same action (${repeated})`
          : '· The assistant appears to be repeating the same action',
      };
    }

    default: {
      // MCP tools: mcp__{server}__{action}
      if (toolName.startsWith('mcp__')) return mcpToolDisplay(toolName, input);

      // Unknown tool — show name as-is
      return { label: toolName, detail: '' };
    }
  }
}

/** The line over a specialist's request. An outside agent's step has only a title of its own, which may not follow "wants to". */
export function askLine(who: string, tool: ToolCallState): { wants: string; label: string } {
  const { label } = friendlyToolDisplay(tool);
  return { label, wants: tool.toolName === 'AgentStep' ? `${who} is asking: ${label}` : `${who} wants to ${toolWantLabel(tool.toolName)}` };
}
