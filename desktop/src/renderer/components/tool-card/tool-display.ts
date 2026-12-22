// The words a tool card's header shows: a label and a short detail per tool.
import { browserToolOf } from '../../../shared/browser-types';
import { browserToolDisplay } from '../browser/browser-tool-display';
import { ToolCallState } from '../../../shared/types';
import { asString } from '../../utils/tool-input';
import { managementDisplay } from '../management-labels';
// Same parser ToolBody uses to pick the card body, so header and body agree.
import { describeChatsearchCall, COPY } from '../../../shared/chatsearch-refs';
import { CLAUDE_CODE_LINK_TOOL, SEND_USER_LINK_TOOL } from '../../../shared/send-user-link';
import { mayReplaceFile, toolActionLabel } from '../../utils/tool-group-summary';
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

// asString (the unknown-input validator this file introduced in PR #295) moved
// to utils/tool-input.ts so ToolBody.tsx can share the exact same idiom.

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
  // WHY each management call has its own verb, in the right tense (Destin, 2026-10-22:
  // "checking the status of subagents or sending additional notes often still reports as
  // 'hiring specialist', which makes it seem like were adding a new subagent when we arent").
  // `active` undefined (a caller with no status) reads as the "-ing" form.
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
  // Fix: a non-string skill crashed .includes() — optional chaining doesn't
  // guard objects (they're not nullish). Non-string args rendered as
  // "[object Object]".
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

export function friendlyToolDisplay(
  tool: ToolCallState,
  ctx?: { taskTargetTitle?: string; taskTargetRunning?: boolean; targetLabel?: string; peer?: { title?: string; delivery?: import('../../../shared/peer-delivery').PeerDeliveryState } },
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
      detail: `preparing… ${(tool.preparingChars ?? 0).toLocaleString()} chars`,
    };
  }
  const { toolName, input } = tool;
  // Q1-Q5's group verbs, reused here so a single card's label tracks status
  // the same way a group's does — past tense once done, "-ing" while running
  // — instead of showing "Reading foo.ts" forever, complete or not (Destin,
  // 2026-09-06 follow-up). The specific file/command/pattern moves into the
  // detail line so the label stays the plain-language action, not the argument.
  // awaiting-approval counts as "active" too — it hasn't happened yet, so the
  // past-tense form ("Ran a command") would claim something that isn't true.
  // A Claude Code background run is still active after its call returned —
  // "Running a command" while it works, "Ran a command" only once it ends.
  const active = tool.status === 'running' || tool.status === 'awaiting-approval'
    || tool.ccBackground?.status === 'running';

  // The Browser (2026-10-13): one wording for both session kinds — a native
  // call is "BrowserAct", a Claude Code one "mcp__youcoded-browser-<id>__BrowserAct".
  const browserTool = browserToolOf(toolName);
  if (browserTool) return browserToolDisplay(browserTool, input, active);
  // WHY failed is its own state (Destin, after-walkthrough Q-shared-words): a refused step read "Created a file" with a small x. A card
  // that failed says what did NOT happen; toolActionLabel's third argument does the same for the file tools below.
  const failed = tool.status === 'failed';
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

    // WHY file names only in Read/Write/Edit rows (2026-11-01 phone test): rows showed raw device paths like
    // /data/user/0/com.youcoded.app.dev/files/home/plants.md. The full path is still in the expanded card.
    case 'Read': {
      // Fix: a non-string file_path crashed basename(); non-number offset/limit
      // and non-string pages rendered "[object Object]" in the detail line.
      const fp = asString(input.file_path);
      const label = toolActionLabel('Read', active);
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
        // Fix: a non-array `files` (malformed input) used to read "Sent 0 files".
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

    case 'Write': {
      // Fix: a non-string file_path crashed basename().
      const fp = asString(input.file_path);
      return {
        label: toolActionLabel(mayReplaceFile(input) ? 'write-over' : 'Write', active, failed),
        detail: fp ? `· ${basename(fp)}` : '',
      };
    }

    case 'Edit': {
      // Fix: a non-string file_path crashed basename(); a non-string old_string
      // crashed .replace().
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
      // Fix: a non-string pattern rendered `Searching for "[object Object]"`.
      const pattern = asString(input.pattern);
      const label = toolActionLabel('Grep', active);
      // Fix: validate each field before interpolating — a malformed (non-string)
      // glob/path/type used to render "[object Object]" or crash basename().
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
      // Fix: a non-string pattern crashed .replace() (objects survive `|| ''`).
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
      return taskDisplay(input, {
        title: tool.specialistRun?.title,
        runStatus: tool.specialistRun?.status,
        targetTitle: ctx?.taskTargetTitle,
        targetRunning,
        active,
      });
    }

    // Claude Code's helper and background-task management, and the native command checks
    // (2026-10-22): their wording lives in management-labels.ts.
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

    case 'Agent': {
      // Fix: a non-string description rendered "Agent: [object Object]".
      const desc = asString(input.description);
      // ⟳ only while the helper is still out there — same rule as Bash above.
      const bg = tool.ccBackground
        ? (tool.ccBackground.status === 'running' && input.run_in_background ? ' ⟳' : '')
        : (input.run_in_background ? ' ⟳' : '');
      const label = desc ? `Agent: ${desc}` : 'Running Sub-Agent';
      // Fix: a malformed (non-string) subagent_type used to render "[object Object]".
      const subagentType = asString(input.subagent_type);
      const detail = subagentType ? `· ${subagentType}` : '';
      return { label: label + bg, detail };
    }

    case 'WebSearch': {
      // Fix: a non-string query rendered "[object Object]" in the detail line.
      const query = asString(input.query);
      return {
        label: toolActionLabel('WebSearch', active),
        detail: query ? `· ${query}` : '',
      };
    }

    case 'WebFetch': {
      // Fix: a non-string url threw inside new URL(), and the catch fallback then
      // rendered it as "[object Object]".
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
      // Fix: a non-string skill crashed .includes() — optional chaining doesn't
      // guard objects (they're not nullish). Non-string args rendered as
      // "[object Object]".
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
      // Fix: a non-array todos (an object survives `|| []` — it's truthy)
      // must never crash .filter()/.find(). Fell all the way through to the
      // generic default before this case existed, showing the bare internal
      // name "TodoWrite" with no detail at all (Destin, 2026-09-06).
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
      // Fix: a non-string subject rendered "New task: [object Object]".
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
      // Fix: a non-string taskId rendered "#[object Object]" (task ids are
      // strings throughout — see task-state.ts).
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
      // WHY its own words for Antigravity (agy/plan-file.ts): its plan has no buttons; an ordinary message answers it.
      return { label: input.answerInChat === true ? 'Plan ready. Reply to approve it or ask for changes.' : 'Plan ready — would you like to proceed?', detail: '' };
    }

    // Native runtime budget gates — synthetic "tools" the harness raises as
    // permission asks (harness-session.ts). They have no real tool call; render
    // plain-language "Continue?" copy, NOT the raw internal name.
    case 'max_steps': {
      const steps = Number(input.steps) || 0;
      return {
        label: 'Continue?',
        detail: `· Claude has taken ${steps} steps on this task without stopping`,
      };
    }

    case 'doom_loop': {
      const repeated = typeof input.repeated === 'string' ? input.repeated : '';
      return {
        label: 'Continue?',
        detail: repeated
          ? `· Claude keeps repeating the same action (${repeated})`
          : '· Claude appears to be repeating the same action',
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
