import { fingerSized } from '../device';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { browserToolOf } from '../../shared/browser-types';
import { browserToolDisplay } from './browser/browser-tool-display';
import { ToolCallState, type FloorStop } from '../../shared/types';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { answerPermission } from '../state/phone-actions';
import PendingAnswerNote from './PendingAnswerNote';
import { useSpecialistDefinition, useSpecialistRunByChild } from '../hooks/useSpecialists';
import { TaskConsentBlock } from './SpecialistEnvelope';
import { hasNestedAsk } from '../utils/specialist-cards';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { Button, Pill, Radio, RadioGroup, Textarea, Tooltip } from './ui';
// The card renders the widths this SHARED derivation produced and sends back only
// which one was chosen — it never builds a rule pattern of its own.
import { AGY_NO_SITE_CHOICE, agyGrantOptions } from '../../shared/agy-grant-options';
import { runsWhatComesIn } from '../../shared/shell-words';
import { bashGrantOptions, bashNoGrantNote, type GrantScope } from '../../shared/bash-grant-shapes';
import { editGrantChoices, isFileEditTool } from '../../shared/edit-grants';
import { CheckIcon, FailIcon, QuestionIcon, ChevronIcon, NoteIcon, StoppedIcon, EndedIcon, ChatIcon } from './Icons';
import BrailleSpinner from './BrailleSpinner';
import ToolBody from './tool-views/ToolBody';
import { useExpandAllToggle, getInitialExpanded } from '../hooks/useExpandAllToggle';
import { isTypingTarget } from '../utils/is-typing-target';
import { useCardKeysLive } from '../state/card-keys-context';
import { usePopupOpen } from '../hooks/use-esc-close';
import { useCompactSurface } from '../state/compact-surface-context';
import { AskQuestionCompact } from './AskQuestionCompact';
import { asString } from '../utils/tool-input';
import { managementTargetId, useBackgroundTarget } from '../hooks/useBackgroundTarget';
import { managementDisplay } from './management-labels';
import { usePeerMessage } from '../hooks/usePeerMessage';
import { normalizeQuestions, isValidQuestions, OTHER, OTHER_LABEL, OTHER_DESCRIPTION, textPlaceholder } from './ask-question-normalize';
// Full-auto safety stop (spec 2026-08-12, M5 2b): per-family copy + the
// status-bar chip colors, so the footer band can never drift from the chip.
import { FullAutoStops, BROAD_ALLOW_COLORS } from './permissions/FullAutoStops';
import { OutsideCommentsAsk } from './permissions/OutsideCommentsAsk';
import { floorAskNote } from './permissions/deny-list-copy';
import { AdminPasswordPrompt } from './permissions/AdminPasswordPrompt';
import { AdminApprovalChoices, type AdminApprovalScope } from './permissions/AdminApprovalChoices';
import { AdminRunStrip } from './permissions/AdminRunStrip';
// Same parser ToolBody uses to pick the card body, so header and body agree.
import { describeChatsearchCall, COPY } from '../../shared/chatsearch-refs';
import { AgyAskDetails, isAgyAsk, isAgyHelperAsk } from './tool-views/AgyAskDetails';
import { CLAUDE_CODE_LINK_TOOL, SEND_USER_LINK_TOOL } from '../../shared/send-user-link';
import { CLAUDE_CODE_NOTIFY_TOOL, NOTIFY_USER_TOOL, notifyFieldsOf } from '../../shared/notify-user';
import { bareDocCommentsToolName } from '../../shared/doc-comments-mcp';
import { endedTag } from '../utils/tool-outcome';
import { mayReplaceFile, toolActionLabel } from '../utils/tool-group-summary';
import { appToolDisplay } from '../utils/app-tool-words';
import { PlanApprovalCard } from './PlanApprovalCard';
import { ExpiredApprovalActions } from './ExpiredApprovalActions';
import { shellEndKind } from '../state/native-run-facts';
import { siteKeyFor } from '../../shared/site-key';
import type { ToolCardAsk } from './permissions/ToolCardAsk';

// --- Helpers for friendly display ---

function basename(filepath: string): string {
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
function skillBareName(input: Record<string, unknown>): string {
  // Fix: a non-string skill crashed .includes() — optional chaining doesn't
  // guard objects (they're not nullish). Non-string args rendered as
  // "[object Object]".
  const skill = asString(input.skill);
  return skill.includes(':') ? skill.split(':').slice(-1)[0] : skill;
}

/** "a and b" / "a, b and c" — with a repeat collapsed to "a ×2", the way a
 *  tool group summarises "Read, Grep ×2". */
function joinSkillNames(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const parts = [...counts.entries()].map(([n, c]) => (c > 1 ? `${n} \u00d7${c}` : n));
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * One card for SEVERAL skill invocations in a turn: "Invoked 2 skills:
 * brainstorming and writing-plans" (Destin, 2026-09-02 bubble-grouping deck,
 * B-7: "instead of one card above another, a single card that concatenates").
 * Same dashed, non-interactive shell as the single Skill card — it is an
 * annotation, not an expandable card. Status is the stack's: a failed skill
 * shows the fail glyph, one still launching shows the spinner, else the note.
 * Rendered by AssistantTurnBubble's trailing skill row when a turn invoked
 * two or more skills; a single skill keeps its own card.
 */
export function StackedSkillsCard({ skills }: { skills: ToolCallState[] }) {
  const names = skills.map((t) => skillBareName(t.input) || 'skill');
  const anyFailed = skills.some((t) => t.status === 'failed');
  const anyRunning = skills.some((t) => t.status === 'running' || t.status === 'awaiting-approval');
  return (
    <div className="border border-dashed border-edge-dim/60 rounded-lg overflow-hidden" data-testid="stacked-skills">
      <div className="w-full flex items-center gap-1.5 px-3 py-1.5 text-left">
        {anyRunning ? (
          <BrailleSpinner size="sm" />
        ) : anyFailed ? (
          <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : (
          <NoteIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        )}
        <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />
        <span className="text-xs font-medium text-fg-2">
          Invoked {skills.length} skills: {joinSkillNames(names)}
        </span>
      </div>
    </div>
  );
}

/** "Server: Action · first value" for a connected server's tool (`mcp__server__action`). */
function mcpToolDisplay(toolName: string, input: Record<string, unknown>): { label: string; detail: string } {
  const parts = toolName.slice(5).split('__');
  const server = parts[0] ? titleCase(parts[0]) : toolName;
  const action = parts[1] ? titleCase(parts[1]) : '';
  // The most interesting input value is the detail.
  const value = Object.values(input).find((v): v is string => typeof v === 'string' && v.length > 0);
  return { label: action ? `${server}: ${action}` : server, detail: value ? `· ${truncate(value, 60)}` : '' };
}

export function friendlyToolDisplay(
  tool: ToolCallState,
  ctx?: { taskTargetTitle?: string; taskTargetRunning?: boolean; targetLabel?: string; peer?: { title?: string; delivery?: import('../../shared/peer-delivery').PeerDeliveryState } },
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

    // "Notify user" is not drawn in the chat; this title is for places that list every step.
    case CLAUDE_CODE_NOTIFY_TOOL: case NOTIFY_USER_TOOL: return { label: 'Notified you', detail: `· ${notifyFieldsOf(input).label}` };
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

// Synthetic updatedPermissions payload for a native "Always allow". The native
// broker's respond() reads "always" purely from a non-empty updatedPermissions
// array + behavior:allow (it ignores the array's CONTENTS — the host derives the
// remembered rule from the tool call itself), so any single-element marker works.
// CC asks keep sending their real suggestion string. Task 13.
/** D2: the folder a project-scoped grant is actually pinned to. The subject is
 *  built from the call's `work_dir` resolved against the session folder
 *  (tools/task.ts), so naming the session folder is only right when the call
 *  did not narrow to a subdirectory — and a note that names the wrong folder
 *  is worse than one that names none. Falls back to a folder-less phrase
 *  rather than guessing. */
function grantFolderName(workDir: unknown, sessionCwd?: string): string {
  const given = typeof workDir === 'string' ? workDir.trim() : '';
  // Resolve the way tools/task.ts does (work_dir against the session cwd)
  // instead of taking the last segment of whatever was typed. Without this,
  // './' read as the folder literally named "." and '..' as one named "..",
  // so the note said "in . only" — a folder name that exists nowhere.
  // Hand-rolled because the renderer bundle has no Node `path`: split on both
  // separators, drop '' and '.', pop on '..'. Only the LAST segment is ever
  // shown, so this needs to be right about the name, not about the whole path.
  const raw = given.replace(/\\/g, '/');
  const absolute = raw.startsWith('/') || /^[A-Za-z]:\//.test(raw);
  const parts = absolute ? [] : (sessionCwd ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  // Never invent a name: an empty result (no session cwd, or '..' walked past
  // the root) falls back to the folder-less phrase, as it did before.
  return parts[parts.length - 1] || 'this project';
}

const NATIVE_ALWAYS_ALLOW = 'native:always-allow';

export function PermissionButtons({ requestId, suggestions, denyListed, command, filePath, chainsHonoured, folderName, toolName, external, specialistName, suppressAlwaysAllow, floorStop, alwaysAllowNote, site, permissionMode, onResponded, onFailed, onAnswerNow, answerUnconfirmed = false, bare = false, noKeyboard = false, custom }: {
  requestId: string;
  /** A non-tool ask (the browser's) that must look and behave exactly like a tool ask (Destin, 2026-11-02): same
   *  colours, keys and click-only rule, with its own question, note and place to send the answer. */
  custom?: { question: string; note?: React.ReactNode; body?: React.ReactNode; money?: { approve: string; decline: string; chat?: string; approveVariant?: 'primary'; approveDisabled?: boolean; lead?: React.ReactNode }; answer: (decision: object) => Promise<unknown> };
  /** Specialists 1c: render the generic row WITHOUT its own band (border/bg/
   *  padding) so a host can lay it out inline — the specialists popup puts the
   *  buttons on the same line as the request. Confirm and safety-stop paths
   *  keep their band. */
  bare?: boolean;
  suggestions?: string[];
  /** Deny-listed native ask → gate "Always allow" behind a consequence confirm. */
  denyListed?: boolean;
  /** The exact command the remembered rule will store, echoed in the confirm so
   *  the user can see precisely what they're granting. Deny-listed asks are
   *  Bash-only (DESTRUCTIVE_DENY_LIST has no non-Bash entries), so this is
   *  `input.command` — the same string harness-session.ts:562 persists. */
  command?: string;
  /** Q-2/Q-3: the file a Write/Edit ask is about, as the assistant wrote it. Gives the edit card its extra choices
   *  ("Allow for this chat", and "Only this file" vs "Files in <folder>" under Always allow). */
  filePath?: string;
  /** Q-1: set by the native host when this session's shell reads a joined-up command the way the engine does. Without it the
   *  card does not offer "Each part on its own" (rules that never fire would be a silent no-op). */
  chainsHonoured?: boolean;
  /** Basename of the session cwd. The rule is scoped to that directory's slug
   *  (permission-store.ts:35-43), so naming the folder is what makes the grant's
   *  scope checkable — a worktree does NOT inherit its parent repo's rules. */
  folderName?: string;
  toolName?: string;
  external?: boolean;
  specialistName?: string;
  /** Budget gates (max_steps / doom_loop) are a binary "Continue?" — never offer
   *  "Always allow" (it'd persist a rule that permanently disables the guard).
   *  Also set for an external-directory ask, where a remembered rule could
   *  never be consulted (harness-session.ts, step 4). */
  suppressAlwaysAllow?: boolean;
  /** Which floor below the rules forced this ask, if any — names the Full-auto
   *  stop band when the deny-list has no family for the command. */
  floorStop?: FloorStop;
  /** D2: one line stating HOW WIDE this card's "Always allow" actually is.
   *  Only the caller knows (a hire card reads the specialist's grantScope), and
   *  the button label cannot carry it without becoming a sentence. Shown only
   *  when the button is actually offered — a note about a control that is not
   *  there is noise. */
  alwaysAllowNote?: string;
  /** Ask first, websites: the site a WebFetch ask is about (shared/site-key.ts), so
   *  the card can name it plainly. Only a native ask shows it; Claude Code asks about
   *  websites in its own words. */
  site?: string;
  /** The session's mode when the ask fired (native broker only). 'full-auto'
   *  + denyListed renders the safety-stop footer instead of the generic row —
   *  Full auto's only rule-based ask IS the destructive-command stop, and a
   *  generic "may I?" there reads as noise (spec 2026-08-12, M5 2b). */
  permissionMode?: 'ask' | 'auto-edit' | 'full-auto';
  onResponded?: () => void;
  onFailed?: () => void;
  /** One-core R6-2: on a phone, answers the card at once and sees the answer through (state/phone-actions.ts); returns true when it took the answer. */
  onAnswerNow?: (decision: object) => boolean;
  /** The card was put back after an answer got no reply (kept on the tool, so it survives this component remounting). */
  answerUnconfirmed?: boolean;
  /** Click/tap only — no global arrow/Enter handling. WHY: every card's Enter
   *  listener is window-wide and the first one registered wins, so with a
   *  helper's request sitting beside the main assistant's, Enter meant for one
   *  could approve the other (a deny-listed helper command included). Helper
   *  requests therefore always take an explicit click. */
  noKeyboard?: boolean;
}) {
  const [responding, setResponding] = useState(false);
  // Native asks carry NO CC permission_suggestions, but Always-allow must still
  // be offered (Task 8 carry-forward). The broker mints `native-${uuid}` request
  // ids, so the prefix is the cleanest native discriminator — no extra state to
  // thread. CC keeps its suggestions-gated behavior unchanged.
  const isNative = requestId.startsWith('native-');
  const hasSuggestions = !!(suggestions?.length);
  // Antigravity: main offers this marker only for an ask it can remember (agy/grants.ts); the choices and the saved rule are native's own.
  const agyGrant = suggestions?.[0] === 'agy:always-allow';
  const agySites = !suggestions?.includes(AGY_NO_SITE_CHOICE);
  // canAlwaysAllow also gates on noGrantPossible (declared below with the grant
  // options) — see its definition for the one case it removes the button.
  // Full-auto's only rule-based ask is a deny-list stop — swap the generic row
  // for the safety-stop footer the compare view settled (workbench surface
  // 'full-auto-ask', R1–R4). Every other combination keeps the row as-is.
  // WHY: add admin scopes to the existing confirmation, including older asks
  // without the admin floor marker. Other floors still cannot be remembered.
  const adminStop = floorStop === 'admin';
  const canChooseAdmin = isNative && (adminStop || (!floorStop && /^\s*sudo\s/.test(command ?? '')))
    && !runsWhatComesIn(command ?? ''); // `sudo bash`: no answer about it can be kept
  const suppressBroadChoice = suppressAlwaysAllow && !canChooseAdmin;
  const [adminApprovalScope, setAdminApprovalScope] = useState<AdminApprovalScope>('command');
  const fullAutoStop = (permissionMode === 'full-auto' && !!denyListed) || adminStop;
  // WHY: a forced outside-folder ask isn't deny-listed, but without its own
  // safety-stop copy Full Auto looks broken and offers no session-scoped choice.
  const externalStop = isNative && permissionMode === 'full-auto' && external === true
    && !specialistName && (toolName === 'Write' || toolName === 'Edit');
  const budgetStop = isNative && permissionMode === 'full-auto'
    && (toolName === 'doom_loop' || toolName === 'max_steps');
  const siteAsk = isNative && toolName === 'WebFetch' && !!site;
  const [confirmingExternal, setConfirmingExternal] = useState(false);
  // WHY (card #207): a comment tool reaching a file outside the chat's project
  // gets its own three-choice row — once / this chat / no — like the Browser's
  // site ask. "This chat" covers comments on any outside file until the chat
  // ends (Destin chose any-file over per-folder, 2026-10-29); it never covers
  // editing those files. Both surfaces flag the ask `external`: the native
  // path guard, and main.ts for Claude Code's comment server. A helper's ask
  // keeps the plain row — a helper can never hold a chat-wide grant.
  const outsideComments = external === true && !specialistName && bareDocCommentsToolName(toolName ?? '') !== null;
  // Consequence-gated confirm strip (deny-listed asks) — mirrors the delete-model
  // confirm in LocalModelsSection: replace the button row with a plain-language
  // warning + Cancel / confirm.
  const [confirmingAlways, setConfirmingAlways] = useState(false);

  // M5 2c — the widths this command may be granted at. The card shows what the
  // SHARED derivation produced and never builds a pattern itself; it sends back
  // only which option was chosen (see alwaysAllowDecision). Only native asks
  // carry a real Bash command — CC asks keep their suggestions-driven behavior.
  const grantOptions = useMemo(
    () => (typeof command !== 'string' ? [] : agyGrant ? agyGrantOptions(command, agySites) : isNative ? bashGrantOptions(command, { chains: chainsHonoured === true }) : []),
    [isNative, agyGrant, agySites, command, chainsHonoured],
  );
  // A Bash ask whose command yields NO option may not be always-allowed at all
  // (a bare `git push`: its target is not in the command and changes underneath
  // the grant). Non-Bash native asks have no options and are unaffected.
  const noGrantNote = useMemo(
    () => (isNative && typeof command === 'string' ? bashNoGrantNote(command) : null),
    [isNative, command],
  );
  // Q-2/Q-3: an ordinary file-edit ask (not outside the project, not a helper's, no floor) gets an "Allow for this chat"
  // button, and its Always allow asks "this file or this folder?". Same list the shared module gave main, so the
  // sentence and the stored rule cannot disagree.
  const editAsk = isNative && !specialistName && isFileEditTool(toolName) && typeof filePath === 'string' && !external && !floorStop;
  // WHY apart from editAsk: an Antigravity edit gets the same "this file or this folder?" but not the chat-long button.
  const editGrant = editAsk || (agyGrant && isFileEditTool(toolName) && typeof filePath === 'string');
  const editChoices = useMemo(() => (editGrant ? editGrantChoices(filePath) : []), [editGrant, filePath]);
  const choices: Array<{ scope: GrantScope; label: string; limits: string; parts?: string[] }> = grantOptions.length > 0 ? grantOptions : editChoices;
  const noGrantPossible = isNative && typeof command === 'string' && grantOptions.length === 0;
  // Which width the user picked. Preselected narrow; irrelevant when the
  // derivation offered only one option (see chosenScope).
  const [grantPick, setGrantPick] = useState<GrantScope>('exact');
  const chosenScope: GrantScope = choices.length === 1 ? choices[0].scope : grantPick;
  const chosen = choices.find((o) => o.scope === chosenScope) ?? choices[0];
  const canAlwaysAllow = (hasSuggestions || isNative) && !suppressAlwaysAllow && !noGrantPossible;
  // Both layouts start on index 0 — Yes / Run it, a one-time allow.
  // WHY: the generic row used to start on Always allow, so any Enter the card
  // caught saved a lasting rule; a stray key must never be able to do that
  // (2026-09-14). Always allow stays one arrow press away.
  const [focusIdx, setFocusIdx] = useState(0);
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([]);

  // Set when an answer got NO reply (the call rejected); cleared on the next try.
  const [unconfirmed, setUnconfirmed] = useState(false);
  // WHY a refusal is kept apart: when the host REFUSED an answer (and said why), "couldn't confirm it reached" would be false and unhelpful; the reason is shown instead.
  const [refusal, setRefusal] = useState<string | null>(null);
  const handleRespond = useCallback(async (decision: object) => {
    // A phone draws the answer at once and the helper sees it through; this component never waits (it is gone the moment the card is answered).
    if (onAnswerNow?.(decision)) return;
    setResponding(true);
    setUnconfirmed(false);
    setRefusal(null);
    try {
      // A non-tool ask is answered through its own channel, not the session's permission socket.
      const delivered = await (custom ? custom.answer(decision) : (window as any).claude.session.respondToPermission(requestId, decision));
      if (delivered === false) {
        // The host confirmed the request is already closed — that one IS expired.
        console.warn('Permission response not delivered — socket already closed');
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch (err) {
      console.error('Failed to respond to permission:', err);
      setResponding(false);
      // WHY no onFailed here (error inventory 2026-09-10, false message 3): a
      // rejected respond is an UNANSWERED one — over remote access the 30-second
      // timeout, which remote-shim.ts documents as a request that MAY have run.
      // onFailed marks the card failed as "expired" and broadcasts that to every
      // device, asserting the answer was lost when it may have arrived. The card
      // stays answerable instead, and says what is actually known.
      const why = (err as { refusal?: unknown } | null)?.refusal;
      if (typeof why === 'string' && why) setRefusal(why); else setUnconfirmed(true);
    }
  }, [requestId, onResponded, onFailed, onAnswerNow, custom]);
  // Same sentence in every button layout below (and in the question card and the
  // buddy's compact strip): the answer's fate is unknown, so it says only that.
  const unconfirmedNote = refusal ? (
    // MOCKUP wording: the reason is main's own short sentence.
    <p role="alert" className="text-3xs text-fg-muted leading-relaxed">That answer wasn&apos;t accepted: {refusal}. Pick again and send it again.</p>
  ) : unconfirmed || answerUnconfirmed ? (
    <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
      YouCoded couldn&apos;t confirm your answer reached the session. If this is still waiting for you, answer again.
    </p>
  ) : null;

  // The "Always allow" decision: CC sends its first real suggestion; native sends
  // the synthetic marker the broker reads as always.
  const alwaysAllowDecision = () =>
    canChooseAdmin ? { decision: { behavior: 'allow' }, adminApprovalScope } : hasSuggestions
      ? { decision: { behavior: 'allow' }, updatedPermissions: [suggestions![0]], ...(agyGrant ? { grantScope: chosenScope } : {}) }
      // A SELECTOR, never a pattern — the session re-derives the rule. Sending a
      // pattern from here would let the renderer write the top precedence layer.
      : { decision: { behavior: 'allow' }, updatedPermissions: [NATIVE_ALWAYS_ALLOW], grantScope: chosenScope };

  // Admin commands use the SAME consequence confirmation as other restricted actions.
  const onAlwaysAllow = useCallback(() => {
    if (canChooseAdmin || denyListed || choices.length > 0) { setConfirmingAlways(true); return; }
    handleRespond(alwaysAllowDecision());
  }, [canChooseAdmin, adminApprovalScope, denyListed, choices.length, handleRespond, hasSuggestions, suggestions, chosenScope]);

  // Keyboard order matches the visible row: Run it / Deny / Always allow.
  const actions = useRef<(() => void)[]>([]);
  actions.current = outsideComments
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
      ]
    : externalStop || budgetStop
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
        ...(externalStop ? [() => setConfirmingExternal(true)] : []),
      ]
    : fullAutoStop
    ? [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        () => handleRespond({ decision: { behavior: 'deny' } }),
        // Hidden (and so not in the arrow-key walk) when the ask can never be
        // remembered — the removal-target floor's stop is one.
        ...(suppressBroadChoice ? [] : [onAlwaysAllow]),
      ]
    : [
        () => handleRespond({ decision: { behavior: 'allow' } }),
        ...(editAsk ? [() => handleRespond({ decision: { behavior: 'allow' }, allowEditsForChat: true })] : []),
        ...(canAlwaysAllow ? [onAlwaysAllow] : []),
        () => handleRespond({ decision: { behavior: 'deny' } }),
      ];
  const count = actions.current.length;
  // Button positions in the default row (keyboard focus and refs follow them).
  const chatIdx = editAsk ? 1 : -1;
  const alwaysIdx = canAlwaysAllow ? (editAsk ? 2 : 1) : -1;
  const noIdx = 1 + (editAsk ? 1 : 0) + (canAlwaysAllow ? 1 : 0);

  // Global keyboard navigation: arrows cycle, Enter activates. Suspended while
  // the consequence confirm is open so arrow/Enter don't drive the hidden row,
  // and while this card's chat is not the one on screen.
  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (responding || confirmingAlways || confirmingExternal || !keysLive || noKeyboard) return;
    const handler = (e: KeyboardEvent) => {
      // WHY: InputBar sends on an Enter that reaches the page body and marks it
      // handled. That one keypress is the message, not an answer to this card.
      if (e.defaultPrevented) return;
      // Don't steal keyboard events when user is typing in an input
      if (isTypingTarget(e.target as Element)) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, its keys are its own —
      // Enter on an empty spot in the popup answered this card behind it, and a digit could too.
      if (popupOpen()) return;

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setFocusIdx(prev => {
          const next = e.key === 'ArrowRight' ? (prev + 1) % count : (prev - 1 + count) % count;
          buttonsRef.current[next]?.focus();
          return next;
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        actions.current[focusIdx]?.();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, confirmingAlways, confirmingExternal, keysLive, noKeyboard, focusIdx, count, popupOpen]);

  const pad = fingerSized() ? 'py-2' : 'py-1';
  const ring = 'ring-2 ring-white/40';

  // Consequence-gated confirm — plain-language warning before persisting a rule
  // for a deny-listed action. Cancel returns to the card (the buttons re-render).
  if (confirmingAlways) {
    return (
      <div className="px-3 py-2 space-y-2 border-t border-edge bg-inset/30">
        {/* The header carries the ask so the body only has to carry the risk.
            Naming the folder keeps the promise checkable — the remembered rule is
            cwd-scoped, so "in this folder" alone would be unverifiable. */}
        {/* The heading names what is actually being granted (compare R2·C): the
            shipped "this exact command" is FALSE the moment the only option is a
            named grant like "Always allow pushing to master", and ambiguous when
            there are two options to choose between. */}
        <p className="text-xs font-medium text-fg-2">
          {canChooseAdmin ? 'Always allow admin commands?' : choices.length > 1
            ? `Always allow this${folderName ? ` in ${folderName}` : ''}?`
            : choices.length === 1 && choices[0].scope === 'wide'
              ? `${choices[0].label}${folderName ? ` in ${folderName}` : ''}?`
              : `Always allow this exact command${folderName ? ` in ${folderName}` : ''}?`}
        </p>
        {(command ?? (editGrant ? filePath : undefined)) && (
          <p className="text-2xs leading-relaxed text-fg-2 bg-inset/70 px-2 py-1.5 rounded-sm break-all">
            {command ?? filePath}
          </p>
        )}
        {denyListed && (
          <p className="text-2xs text-fg-dim leading-relaxed">
            {/* Owner-set copy (2026-08-12), shared by every mode's confirm. The
                rule also applies to the REST OF THIS SESSION — the "future
                sessions" understatement was accepted knowingly. Gated on
                denyListed: an ordinary command never carried this warning, and
                showing "may delete files" over `npm run build` would be the
                misleading-error failure in a different costume. */}
            {/* Destin's 2026-08-26/27 copy review: "This can delete", and the
                "during future sessions" hedge dropped — the rule is simply on
                from now on in this project. */}
            {canChooseAdmin ? "This runs with full control of your computer, and you won't be asked again within the scope you choose."
              : "This can delete files or change published code, and you won't be asked again in this project."}
          </p>
        )}
        {/* The width choice. Only rendered when the derivation actually produced
            two — a named grant replaces its exact rung rather than sitting beside
            it, so every `git push` lands on the single-option path. */}
        {canChooseAdmin ? <AdminApprovalChoices scope={adminApprovalScope} onChange={setAdminApprovalScope} responding={responding} /> : choices.length > 1 && (
          <RadioGroup
            options={choices.map((o) => o.scope)}
            value={chosenScope}
            onChange={(next) => setGrantPick(next as GrantScope)}
            aria-label="How much to allow"
            className="flex flex-col gap-1.5 pt-0.5"
          >
            {choices.map((o) => (
              <button
                key={o.scope}
                type="button"
                disabled={responding}
                onClick={() => setGrantPick(o.scope)}
                className="flex items-start gap-2 text-left disabled:opacity-50 rounded-md px-1 -mx-1 state-layer"
              >
                <Radio checked={chosenScope === o.scope} onChange={() => setGrantPick(o.scope)} className="mt-0.5" />
                <span className="text-2xs text-fg-2 break-all">
                  {o.scope === 'exact' ? (editGrant ? 'Only this file' : 'Only this exact command') : o.label}
                </span>
              </button>
            ))}
          </RadioGroup>
        )}
        {/* What the grant will NOT cover. This is the item's ONLY warning about
            the two cases that re-ask anyway (a chained command, a flag that
            changes what the command does) — the after-the-fact explanation was
            deliberately dropped, so this line is load-bearing. Settled R2·C. */}
        {/* Q-1: a joined-up command's "each part" choice lists what will be remembered, one line per part. */}
        {!canChooseAdmin && chosen?.parts && chosen.parts.length > 0 && (
          <ul aria-label="What will be remembered" className="list-disc pl-4 space-y-0.5 text-2xs text-fg-2 break-all">
            {chosen.parts.map((part) => <li key={part}>{part}</li>)}
          </ul>
        )}
        {!canChooseAdmin && chosen && (
          <p className="text-3xs text-fg-muted leading-relaxed">{chosen.limits}</p>
        )}
        <div className="flex items-center gap-2">
          {/* "Allow once" IS the plain-allow decision, so it wears the same green
              as Yes. Previously this slot was Cancel, which dead-ended back on the
              button row and still left the user owing an answer.

              These permission buttons deliberately do NOT go through ui/Button
              (spec §11, change 61). Their green/red/blue are STATUS colors, not
              theme surfaces — desktop/CLAUDE.md keeps those hardcoded — and
              Destin explicitly kept the red on "Always allow" even though red
              means "No" one row down: muscle memory on the app's most-clicked
              control beats colour-semantics tidiness. Only the radius normalizes
              to the app's one control radius (was rounded-sm). */}
          <button
            disabled={responding}
            onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
            className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50`}
          >
            Nevermind, allow once
          </button>
          <button
            disabled={responding}
            onClick={() => handleRespond(alwaysAllowDecision())}
            className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50`}
          >
            Always allow
          </button>
        </div>
        {unconfirmedNote}
      </div>
    );
  }

  // Card #267: an ask that spends money. Same frame, question and note as the generic ask below; only the buttons differ
  // (flush right; the generic ask's own button pills).
  // Absent `custom.money`, nothing here runs and every other ask is unchanged.
  if (custom?.money) {
    const m = custom.money;
    return (
      <div className={bare ? 'space-y-2' : 'px-3 py-2 border-t border-edge bg-inset/30 space-y-2'}>
        <p className="text-xs font-medium text-fg-2 break-words">{custom.question}</p>
        {custom.body}
        {custom.note && <p className="text-3xs text-fg-muted leading-relaxed">{custom.note}</p>}
        {/* Same row, order and left edge as the generic ask (Yes first, then the chat-wide choice, then No). */}
        <div className={`flex flex-wrap items-center gap-2 ${m.approveVariant === 'primary' ? 'justify-end' : ''}`}>
          {m.approveVariant === 'primary' ? (
            // A step that is not an approval (Connect a provider). WHY the outlined button first and the filled one LAST, flush right: that is
            // the approved picture (design3-media-approval-b-header-chatgpt-only / -no-provider) and the guide's rule that the primary sits at the right end.
            <>
              <Button variant="secondary" size="sm" disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'deny' } })}>{m.decline}</Button>
              <Button variant="primary" size="sm" disabled={responding || m.approveDisabled} onClick={() => handleRespond({ decision: { behavior: 'allow' } })}>{m.approve}</Button>
            </>
          ) : (
            // Destin (2026-11-18): "just use normal approval card styling" - the very pills the generic ask uses
            // (green yes, blue chat-wide choice, red no), in its order, with this ask's words.
            <>
              <button disabled={responding || m.approveDisabled} onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50`}>{m.approve}</button>
              {m.chat && <button disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'allow' }, allowForChat: true })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg whitespace-nowrap ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50`}>{m.chat}</button>}
              <button disabled={responding} onClick={() => handleRespond({ decision: { behavior: 'deny' } })}
                className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50`}>{m.decline}</button>
            </>
          )}
          {m.lead}
        </div>
        {unconfirmedNote}
      </div>
    );
  }

  if (outsideComments) return (
    <OutsideCommentsAsk inset={bare} responding={responding} focusIdx={focusIdx} buttonsRef={buttonsRef}
      pad={pad} ring={ring} unconfirmedNote={unconfirmedNote} onChoose={(i) => actions.current[i]()} />
  );

  if (confirmingExternal || externalStop || budgetStop || fullAutoStop) return (
    <FullAutoStops
      kind={externalStop || confirmingExternal ? 'external' : budgetStop ? 'budget' : 'danger'}
      inset={bare} confirmingExternal={confirmingExternal} toolName={toolName} command={command}
      floorStop={floorStop} suppressAlwaysAllow={suppressBroadChoice}
      adminOutsideFullAuto={adminStop && permissionMode !== 'full-auto'}
      specialistName={specialistName} folderName={folderName} responding={responding}
      focusIdx={focusIdx} buttonsRef={buttonsRef} pad={pad} ring={ring} unconfirmedNote={unconfirmedNote}
      onAllow={() => handleRespond({ decision: { behavior: 'allow' } })}
      onDeny={() => handleRespond({ decision: { behavior: 'deny' } })}
      onAlways={onAlwaysAllow} onOpenExternal={() => setConfirmingExternal(true)}
      onBackExternal={() => setConfirmingExternal(false)}
      onGrantExternal={() => handleRespond({ decision: { behavior: 'allow' }, allowExternalEditsForSession: true })}
    />
  );

  return (
    // Same §11/change-61 carve-out as the confirm row above: status colors stay,
    // radius normalizes. The `ring` here is NOT a focus ring — it tracks focusIdx,
    // the Arrow Left/Right roving selection. Arrow keys also move real DOM focus
    // (buttonsRef[next].focus()), so adding ui/Button's focus-visible ring would
    // paint an accent ring on top of this one on the selected button. Left alone
    // on purpose; don't "finish the migration" by adding FOCUS_RING here.
    <div className={bare ? 'space-y-1.5' : 'px-3 py-2 border-t border-edge bg-inset/30 space-y-1.5'}>
    {/* Ask first, websites: the question names the site, like the other asks' headings
        ("Always allow this exact command?"), so the person never has to infer it from
        the card's header line. */}
    {siteAsk && <p className="text-xs font-medium text-fg-2 break-all">Visit {site}?</p>}
    {custom && <p className="text-xs font-medium text-fg-2 break-words">{custom.question}</p>}
    {/* WHY flex-wrap: an edit ask has four buttons; at phone width a whole button dropping to the next row reads
        cleaner than a label split in two (same as OutsideCommentsAsk). */}
    <div className="flex flex-wrap items-center gap-2">
      <button
        ref={el => { buttonsRef.current[0] = el; }}
        disabled={responding}
        onClick={() => handleRespond({ decision: { behavior: 'allow' } })}
        className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50 ${focusIdx === 0 ? ring : ''}`}
      >
        Yes
      </button>
      {/* Q-2: edits only. Allows edits until this chat ends; nothing is saved to Settings.
          WHY this label and colour (round-3 deck E-1, "not how we've styled this anywhere else"): it copies the one
          existing chat-long button, OutsideCommentsAsk's "Allow for this chat" — same words, same blue — instead of
          the pale one-off green it had. */}
      {editAsk ? (
        <button
          ref={el => { buttonsRef.current[chatIdx] = el; }}
          disabled={responding}
          onClick={() => handleRespond({ decision: { behavior: 'allow' }, allowEditsForChat: true })}
          className={`px-3 ${pad} text-xs font-medium rounded-lg whitespace-nowrap ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50 ${focusIdx === chatIdx ? ring : ''}`}
        >
          Allow for this chat
        </button>
      ) : null}
      {canAlwaysAllow ? (
        <button
          ref={el => { buttonsRef.current[alwaysIdx] = el; }}
          disabled={responding}
          onClick={onAlwaysAllow}
          className={`px-3 ${pad} text-xs font-medium rounded-lg ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50 ${focusIdx === alwaysIdx ? ring : ''}`}
        >
          Always allow
        </button>
      ) : null}
      <button
        ref={el => { buttonsRef.current[noIdx] = el; }}
        disabled={responding}
        onClick={() => handleRespond({ decision: { behavior: 'deny' } })}
        className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50 ${focusIdx === noIdx ? ring : ''}`}
      >
        No
      </button>
    </div>
      {/* Why there is no "Always allow" here. Without it a missing button on a
          command the user runs constantly reads as a bug rather than a decision
          (compare R2·C). Shape-owned copy — see CommandShape.noGrantNote. */}
      {noGrantPossible && noGrantNote && !floorStop && (
        <p className="text-3xs text-fg-muted leading-relaxed">{noGrantNote}</p>
      )}
      {/* A floor below the rules forced this card (rm-target / secret paths):
          say why it has no "Always allow" and will keep asking. Replaces the
          shape note above so the card never gives two reasons. */}
      {floorStop && (
        <p className="text-3xs text-fg-muted leading-relaxed">{floorAskNote(floorStop)}</p>
      )}
      {/* What each answer covers, in words — Yes is per chat (not per page) and
          Always allow is per site and folder, which the buttons alone cannot say. */}
      {siteAsk && (
        <p className="text-3xs text-fg-muted leading-relaxed">
          Yes lets the assistant visit {site} for the rest of this chat.
          {canAlwaysAllow ? ` Always allow remembers ${site}${folderName ? ` in ${folderName}` : ''}.` : ''}
        </p>
      )}
      {custom?.note && <p className="text-3xs text-fg-muted leading-relaxed">{custom.note}</p>}
      {/* D2: the promise "Always allow" is about to make, in the user's words.
          Gated on canAlwaysAllow so it never describes a button that isn't
          rendered — the failure the noGrantNote above exists to avoid. */}
      {editAsk && (
        <p className="text-3xs text-fg-muted leading-relaxed">
          {/* WHY shorter (round-3 E-1): one clause, in the same words as the button, like OutsideCommentsAsk's note. */}
          Allow for this chat covers edits in this project until the chat ends.
        </p>
      )}
      {canAlwaysAllow && alwaysAllowNote && (
        <p className="text-3xs text-fg-muted leading-relaxed">{alwaysAllowNote}</p>
      )}
      {unconfirmedNote}
    </div>
  );
}

// --- ExitPlanMode UI ---
// Lives in PlanApprovalCard.tsx: its buttons are read off Claude Code's real
// menu, never a fixed list (the old fixed list could approve on "No").

// --- AskUserQuestion UI ---
// Claude Code's AskUserQuestion tool sends 1-4 multiple-choice questions.
// Unlike regular tools (allow/deny), we must collect the user's selections
// and return them via updatedInput.answers so Claude gets the actual answer.

// Ledger G-2 (2026-08-26 harness comparison): every other harness lets the user
// type their own answer; ours only offered the listed choices, and Dismiss ended
// the turn. The card now adds an "Other" row per question plus one text box
// whose placeholder flips between "Explain…" (Other picked — the text IS the
// answer, so it's required) and "Add a note…" (a listed option picked — the
// text is optional steering that rides along with the choice).
//
// The sentinel is an internal selection key only; it never reaches the model.
// A model-authored option literally labelled "__other__" would collide, which
// is not a real risk worth a second code path.

function AskUserQuestionCard({ tool, requestId, onResponded, onFailed }: {
  tool: ToolCallState;
  requestId: string;
  onResponded?: () => void;
  onFailed?: () => void;
}) {
  // Fix: render (and echo back) the NORMALIZED questions, never the raw input —
  // see normalizeQuestions above. Memoized so the array identity is stable for
  // the hook deps below.
  const questions = useMemo(() => normalizeQuestions(tool.input), [tool.input]);
  // Antigravity questions are ours end to end like native ones (main/agy/questions.ts), so they answer by position too.
  const isNative = requestId.startsWith('native-') || requestId.startsWith('agy:');
  // WHY: native asks have independent request-local positions; Claude Code's
  // legacy answer map and card state were keyed by question wording. Q22 keeps
  // that CC behavior, including duplicates, without inventing CC transport IDs.
  const keyFor = (question: string, index: number) => isNative ? String(index) : question;
  const [answers, setAnswers] = useState<Record<string, Set<string>>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const textRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [responding, setResponding] = useState(false);
  // Set when an answer got NO reply (the call rejected); cleared on the next try.
  // Same rule and sentence as PermissionButtons above (error inventory 2026-09-10, #3).
  const [unconfirmed, setUnconfirmed] = useState(false);
  // Track which question is "active" for keyboard nav, and which option is focused
  const [focusedOption, setFocusedOption] = useState(0);
  // The buddy's small window draws this card one question at a time (AskQuestionCompact).
  const compact = useCompactSurface();

  const allAnswered = questions.every((q, qi) => {
    const sel = answers[keyFor(q.question, qi)];
    if (!sel || sel.size === 0) return false;
    // "Other" with nothing typed is not an answer yet — Submit stays off until
    // the user explains, so the model never receives an empty "own answer".
    if (sel.has(OTHER) && !(text[keyFor(q.question, qi)] ?? '').trim()) return false;
    return true;
  });

  const handleSelect = useCallback((key: string, label: string, multiSelect: boolean) => {
    setAnswers(prev => {
      const current = prev[key] || new Set<string>();
      const next = new Set(current);
      if (multiSelect) {
        // Toggle for multi-select
        if (next.has(label)) next.delete(label);
        else next.add(label);
      } else {
        // Replace for single-select
        next.clear();
        next.add(label);
      }
      return { ...prev, [key]: next };
    });
    // Picking Other is an invitation to type — put the cursor in the box so the
    // user doesn't have to click twice. (Deselecting Other leaves focus alone.)
    if (label === OTHER) {
      requestAnimationFrame(() => textRefs.current[key]?.focus());
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!allAnswered || responding) return;
    setResponding(true);
    // Cleared on the next try, like handleDeny and PermissionButtons (code review F8).
    setUnconfirmed(false);
    // Build answers object: question text → "Label" or "Label1, Label2". When
    // Other is selected the typed text takes its place in the list (so a
    // multi-select can be "Charts, my own idea"); when it is NOT selected the
    // typed text becomes a note that rides alongside the choice.
    const answersObj: Record<string, string> = {};
    const notesObj: Record<string, string> = {};
    // Claude Code's own AskUserQuestion input carries free-text notes as
    // `annotations[question].notes` — send that shape too so a CC session
    // receives the note through the same contract its CLI uses.
    const annotationsObj: Record<string, { notes: string }> = {};
    // `picked` / `typed` (Antigravity only): its form takes the ticked options and the typed text apart, and the joined line cannot be split
    // again when a label holds a comma. Native and Claude Code answers are unchanged.
    const sendApart = requestId.startsWith('agy:');
    const orderedAnswers: Array<{ answer: string; note?: string; picked?: string[]; typed?: string }> = [];
    for (const [qi, q] of questions.entries()) {
      const key = keyFor(q.question, qi);
      const sel = answers[key] ?? new Set<string>();
      const typed = (text[key] ?? '').trim();
      const labels = Array.from(sel).filter((l) => l !== OTHER);
      const apart = sendApart ? { picked: [...labels], ...(typed ? { typed } : {}) } : {};
      if (sel.has(OTHER) && typed) labels.push(typed);
      answersObj[q.question] = labels.join(', ');
      orderedAnswers.push({ answer: labels.join(', '), ...(!sel.has(OTHER) && typed ? { note: typed } : {}), ...apart });
      if (!sel.has(OTHER) && typed) {
        notesObj[q.question] = typed;
        annotationsObj[q.question] = { notes: typed };
      }
    }
    const hasNotes = Object.keys(notesObj).length > 0;
    try {
      const delivered = await (window as any).claude.session.respondToPermission(requestId, {
        decision: {
          behavior: 'allow',
          updatedInput: {
            questions,       // Echo back the (normalized) questions array
            answers: answersObj,
            ...(hasNotes ? { notes: notesObj, annotations: annotationsObj } : {}),
            // Only our own hosts (native, Antigravity) understand this field. Never add it to CC's
            // documented question-text-keyed response envelope.
            ...(isNative ? { orderedAnswers } : {}),
          },
        },
      });
      if (delivered === false) {
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch (err) {
      console.error('Failed to respond to AskUserQuestion:', err);
      setResponding(false);
      // WHY not onFailed (error inventory 2026-09-10, false message 3): a rejection got
      // NO reply and may still have run — the same reasoning as PermissionButtons above.
      // The card stays answerable and says the answer could not be confirmed.
      setUnconfirmed(true);
    }
  }, [allAnswered, responding, questions, answers, text, requestId, isNative, onResponded, onFailed]);

  const handleDeny = useCallback(async () => {
    setResponding(true);
    setUnconfirmed(false);
    try {
      const delivered = await (window as any).claude.session.respondToPermission(requestId, {
        decision: { behavior: 'deny' },
      });
      if (delivered === false) {
        setResponding(false);
        if (onFailed) onFailed();
        return;
      }
      if (onResponded) onResponded();
    } catch {
      setResponding(false);
      // Same as Submit: unanswered, not expired.
      setUnconfirmed(true);
    }
  }, [requestId, onResponded, onFailed]);

  // Total flat list of all options across questions (for keyboard nav). The
  // synthetic Other row is a real stop in the list, after each question's own
  // options, so arrow keys reach it like any other choice.
  const allOptions = questions.flatMap((q, qi) => [
    ...q.options.map(o => ({ q, qi, o })),
    { q, qi, o: { label: OTHER, description: OTHER_DESCRIPTION } },
  ]);
  const optionCount = allOptions.length;

  // Keyboard: Arrow Up/Down cycles options, Enter toggles selection, Ctrl+Enter submits.
  // Off while this card's chat is not the one on screen (state/card-keys-context.ts).
  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (responding || !keysLive) return;
    const handler = (e: KeyboardEvent) => {
      // An Enter InputBar already sent as a message is not an answer here.
      if (e.defaultPrevented) return;
      if (isTypingTarget(e.target as Element)) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, its keys are its own —
      // Enter on an empty spot in the popup answered this card behind it, and a digit could too.
      if (popupOpen()) return;

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedOption(prev =>
          e.key === 'ArrowDown' ? (prev + 1) % optionCount : (prev - 1 + optionCount) % optionCount
        );
      } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        // Select the focused option
        if (optionCount > 0) {
          const { q, qi, o } = allOptions[focusedOption];
          handleSelect(keyFor(q.question, qi), o.label, q.multiSelect);
        }
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        // Ctrl/Cmd+Enter to submit
        e.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [responding, keysLive, focusedOption, optionCount, allOptions, handleSelect, handleSubmit, popupOpen]);

  const pad = fingerSized() ? 'py-2' : 'py-1.5';
  let flatIdx = 0; // Running index across all questions' options for keyboard focus

  if (compact) {
    // The buddy's small window: the same answers through a smaller drawing (AskQuestionCompact.tsx says why).
    return (
      <AskQuestionCompact
        questions={questions} keyFor={keyFor} answers={answers} text={text} setText={setText} textRefs={textRefs}
        responding={responding} unconfirmed={unconfirmed} focusedOption={focusedOption} allAnswered={allAnswered}
        onSelect={handleSelect} onSubmit={handleSubmit} onDeny={handleDeny}
      />
    );
  }

  return (
    <div className="border-t border-edge px-3 py-2 space-y-3">
      {questions.map((q, qi) => (
        <div key={qi}>
          <div className="text-xs font-medium text-fg-2 mb-1">
            {q.header && <span className="text-fg-muted mr-1">{/[?:]$/.test(q.header) ? q.header : `${q.header}:`}</span>}
            {q.question}
          </div>
          <div className="space-y-1">
            {[...q.options, { label: OTHER, description: OTHER_DESCRIPTION }].map((opt, oi) => {
              const idx = flatIdx++;
              const selected = answers[keyFor(q.question, qi)]?.has(opt.label) ?? false;
              const focused = idx === focusedOption;
              const isOther = opt.label === OTHER;
              return (
                <button
                  key={oi}
                  aria-label={isOther ? `${OTHER_LABEL} — ${OTHER_DESCRIPTION}` : undefined}
                  disabled={responding}
                  onClick={() => handleSelect(keyFor(q.question, qi), opt.label, q.multiSelect)}
                  // P-18: one row shape for both states — a visible dim border
                  // when unselected, the accent border when selected — so rows
                  // don't jump between "flat" and "outlined" as the user picks.
                  className={`w-full text-left px-2.5 ${pad} rounded-md border text-xs transition-colors
                    ${selected
                      ? 'bg-accent/15 border-accent text-fg'
                      : 'bg-inset/40 border-edge-dim hover:bg-inset/70 text-fg-dim'}
                    ${focused ? 'ring-1 ring-white/30' : ''}
                    disabled:opacity-50`}
                >
                  <div className="flex items-center gap-2">
                    {/* Selection indicator. P-18: the two shapes are written out in
                        full — Tailwind only generates classes it can read verbatim,
                        so a computed `rounded-${...}` never produced any styling. */}
                    <span className={`w-3 h-3 shrink-0 border ${q.multiSelect ? 'rounded-sm' : 'rounded-full'}
                      ${selected ? 'bg-accent border-accent' : 'border-edge'}`}
                    />
                    <span className="font-medium">{isOther ? OTHER_LABEL : opt.label}</span>
                  </div>
                  {opt.description && (
                    <div className="text-fg-muted ml-5 mt-0.5">{opt.description}</div>
                  )}
                </button>
              );
            })}
            {/* One box per question. Its role follows the selection (see
                textPlaceholder): the answer itself when Other is picked, an
                optional steering note otherwise. Ctrl/Cmd+Enter submits from
                inside the box, matching the card-wide shortcut — the window
                handler skips typing targets, so the box handles it itself. */}
            <Textarea
              ref={(el) => { textRefs.current[keyFor(q.question, qi)] = el; }}
              size="sm"
              rows={1}
              disabled={responding}
              value={text[keyFor(q.question, qi)] ?? ''}
              placeholder={textPlaceholder(answers[keyFor(q.question, qi)])}
              aria-label={textPlaceholder(answers[keyFor(q.question, qi)])}
              onChange={(e) => {
                const value = e.target.value;
                setText(prev => ({ ...prev, [keyFor(q.question, qi)]: value }));
                // Grow with the text instead of scrolling inside a one-line box.
                e.target.style.height = 'auto';
                e.target.style.height = `${e.target.scrollHeight}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); handleSubmit(); }
              }}
              // Full row width, like the choices above it — a short box reads as an afterthought.
              className="mt-1 w-full text-xs"
            />
          </div>
        </div>
      ))}
      {/* Submit + Deny buttons.

          Unlike the permission triad above (which keeps its status colors), this
          pair DOES go through ui/Button — Destin's call, spec §11.8 B. Two things
          the migration deliberately drops:
            - Submit hand-rolled its own disabled look (bg-inset/50 + bg-accent/70)
              on top of a real `disabled` prop. The primitive's disabled:opacity-50
              replaces that branch, and the enabled state goes to full accent.
            - Dismiss had a grey→red hover as a bespoke "this rejects" signal.
              Dismissing a question isn't destructive — nothing is lost, Claude
              just doesn't get an answer — so it reads as `ghost`, and position
              plus label already carry "this is the negative option". */}
      <div className="flex items-center gap-2 pt-1">
        <Button
          disabled={!allAnswered || responding}
          onClick={handleSubmit}
          className={pad}
        >
          Submit
        </Button>
        <Button variant="ghost" disabled={responding} onClick={handleDeny} className={pad}>
          Dismiss
        </Button>
      </div>
      {unconfirmed && (
        <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
          YouCoded couldn&apos;t confirm your answer reached the session. If this is still waiting for you, answer again.
        </p>
      )}
    </div>
  );
}

interface Props {
  tool: ToolCallState;
  sessionId?: string;
  // inGroup: true when rendered inside a CollapsedToolGroup. Gates bg-inset so
  // the "lifted card" color only shows inside groups; standalone cards stay
  // transparent and inherit the bubble color.
  inGroup?: boolean;
  /** A permission ask that is not a tool call (the assistant browser's): same card, the caller's words and answer. */
  ask?: ToolCardAsk;
}

export default React.memo(function ToolCard({ tool, sessionId, inGroup = false, ask }: Props) {
  // Seed from the module-level mode so a card that mounts AFTER Ctrl+O fired
  // (e.g. when its parent tool group just opened) starts in the right state.
  // Chatsearch cards used to force-open here (their whole point was the
  // Preview/Resume buttons, hidden by a collapsed header) — reversed by the
  // owner (Task 4, compare surface 'chatsearch-results' R2 'b-closed'):
  // search results are skimmed once and scrolled past, so they now behave
  // like every other tool card and start collapsed same as anything else.
  // A helper's ask is the ONE thing that still force-opens a card, and it
  // applies to a chatsearch card too: its buttons are useless behind a
  // collapsed header (Specialists 1c).
  // WHY: a workflow waiting for the user's OK also opens (approved design, deck cc-workflows-messaging C-7):
  // its steps are what the user is agreeing to, and a folded card showed only Yes/No.
  const workflowAsk = tool.toolName === 'Workflow' && tool.status === 'awaiting-approval';
  // WHY every Antigravity ask too, except a command or a question: the header gives at most one argument, and what the person is agreeing to is all of
  // them, so they must not be behind a click. A command is on the closed card itself (AgyAskDetails),
  // and a question is its own buttons: opened, the card would list the same question again.
  const argumentsAsk = isAgyAsk(tool) && tool.toolName !== 'Bash' && !(tool.toolName === 'AskUserQuestion' && isValidQuestions(tool.input));
  const opensForAsk = workflowAsk || argumentsAsk;
  const [expanded, setExpanded] = useState(() => getInitialExpanded() || hasNestedAsk(tool) || opensForAsk);
  // Opens once per ask; the user can still collapse it afterwards.
  const nestedAsk = hasNestedAsk(tool);
  useEffect(() => { if (nestedAsk || opensForAsk) setExpanded(true); }, [nestedAsk, opensForAsk]);
  useExpandAllToggle(() => setExpanded(true), () => setExpanded(false));
  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  // Optional: the workbench tool gallery (?mode=workbench&view=tools) renders
  // ToolCard outside the ArtifactProvider. Missing cwd just drops the folder
  // name from the confirm header rather than crashing the card.
  // WHY a narrow selector (perf, 2026-09-23): the whole state redrew this memoized card on any file write.
  const sessionCwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  // Specialists 1c: a `task_id` call names ANOTHER card's child — look up that
  // child's run so the header can say "Note to Wren…" (a narrow selector, so
  // this memoized card does not re-render on every session update).
  const taskTargetId = tool.toolName === 'Task' ? asString(tool.input.task_id) : '';
  const taskTarget = useSpecialistRunByChild(sessionId, taskTargetId || undefined);
  // Task 10: same lookup TaskConsentBlock uses, so the Always-allow gate
  // below and the consent envelope above never disagree about whether this
  // hire is a built-in. Hooks can't be called conditionally, so this runs
  // for every card — `agent` is '' for anything that isn't an untargeted
  // Task hire, and useSpecialistDefinition('') returns undefined for free.
  const hireAgent = tool.toolName === 'Task' && !taskTargetId ? asString(tool.input.agent) : '';
  // Fix (Task 10 review): cwd must be gated the SAME as agentId, not passed
  // through unconditionally — passing the real cwd for every card forced a
  // per-project specialists.list() disk read (three folders) off the FIRST
  // tool card of ANY kind in a session, hire or not, and every other card
  // then subscribed to that cache entry and re-rendered on its changes (the
  // roster hook is useState+useEffect, not useSyncExternalStore, so
  // React.memo on ToolCard does not stop it). A hire card still has a truthy
  // hireAgent, so it is unaffected — this only collapses NON-hire cards onto
  // the one shared empty-cwd cache entry instead of a fresh per-project read.
  const hireDefinition = useSpecialistDefinition(hireAgent ? sessionCwd : undefined, hireAgent || undefined);
  // A management call (SendMessage, TaskOutput, TaskStop, BashOutput, KillShell) names
  // the helper or command it acts on — look up that one name (a narrow selector; every
  // other card has no target and subscribes to nothing).
  const targetLabel = useBackgroundTarget(sessionId, managementTargetId(tool.toolName, tool.input));
  // A message to another of your sessions: your title for it and what became of it (deck cc-workflows-messaging A-7, A-8).
  // Subscribes to nothing on any other card.
  const peer = usePeerMessage(sessionId, tool);
  const display: { label: string; detail: React.ReactNode } = ask ? { label: ask.label, detail: ask.detail ?? '' }
    // WHY the plain wording: a server can give its tool the name of one of the app's own, whose wording would then say something else
    // ("Sent a link", before anything was approved). YouCoded's own comment and Pages tools are known by their exact server names
    // (app-tool-words.ts matches only ours), so their ask reads in plain words, still in the "-ing" form: nothing has happened yet.
    : argumentsAsk && tool.toolName.startsWith('mcp__') ? (appToolDisplay(tool.toolName, tool.input, 'active') ?? mcpToolDisplay(tool.toolName, tool.input))
    : friendlyToolDisplay(tool, {
    taskTargetTitle: taskTarget?.title,
    taskTargetRunning: taskTarget ? taskTarget.status === 'running' : undefined,
    targetLabel,
    peer,
  });
  // Specialists 1c: the REAL status of a Task card is its run record, not its
  // tool result — a background hire's result is only the launch ack (Destin's
  // 1b hands-on, Test 4: the card read ✓ while the child was still working).
  const run = tool.toolName === 'Task' ? tool.specialistRun : undefined;
  // G-1: a Bash card with a shell-run record shows the RUN's state the same
  // way — its tool result is only the launch acknowledgment.
  const shell = tool.toolName === 'Bash' ? tool.shellRun : undefined;
  // Claude Code's background Agent / Bash (2026-09-24): same idea — the
  // receipt says 'complete', the run record says whether the work is done.
  // Only on a receipt that succeeded; a failed launch shows the tool's failure.
  const ccBg = tool.status === 'complete' ? tool.ccBackground : undefined;
  const runIcon: 'spinner' | 'check' | 'fail' | 'stopped' | 'ended' | null =
    tool.status === 'awaiting-approval' ? null
    : ccBg ? (ccBg.status === 'running' ? 'spinner' : ccBg.status === 'completed' ? 'check' : ccBg.status === 'failed' ? 'fail' : ccBg.status === 'ended' ? 'ended' : 'stopped')
    : shell ? ({ running: 'spinner', stopped: 'stopped', completed: 'check', failed: 'fail' } as const)[shellEndKind(shell)]
    : !run ? null
    : run.status === 'running' ? 'spinner'
    : run.status === 'completed' ? (tool.specialistReport?.status === 'failed' ? 'fail' : 'check')
    : run.status === 'failed' ? 'fail'
    : 'stopped';
  // Skill tool calls always return "Launching skill: X" with success — the body
  // is pure ceremony. Render header only, no chevron, non-interactive, with a
  // lighter dashed border so it reads as an annotation, not an expandable card.
  const isCompactSkill = tool.toolName === 'Skill';
  // A non-tool ask has nothing to expand: a plain header line like a compact skill's, with the normal border.
  // A call that is over with no arguments, result or error (Antigravity's "Check on helpers") has nothing to expand either.
  const nothingInside = (tool.status === 'complete' || tool.status === 'failed') && !Object.keys(tool.input ?? {}).length
    && !tool.response && !tool.error && !tool.structuredPatch && !tool.subagentSegments?.length
    && !tool.specialistRun && !tool.specialistReport && !tool.shellRun && !tool.ccBackground;
  const staticHeader = isCompactSkill || !!ask || nothingInside;
  // Same helper the header label and the body use, so all three agree.
  const isChatsearch = !!describeChatsearchCall(tool);

  const cardBorder = isCompactSkill
    ? 'border border-dashed border-edge-dim/60'
    : 'border border-edge';
  // select-none: the title row is chrome, not highlightable or copyable
  // (Destin, 2026-09-10). The expandable header is a <button>, which
  // globals.css already covers; the compact-skill header is a <div>, so the
  // class is what covers it. The card's BODY (commands, output) stays selectable.
  const headerClass = isCompactSkill
    ? 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'
    : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left hover:bg-inset/50 transition-colors select-none';
  const headerContent = (
    <>
      {/* Status indicator — a Task card with a run record shows the RUN's
          state (see runIcon); every other card shows the tool's. */}
      {runIcon === 'spinner' && <BrailleSpinner size="sm" />}
      {runIcon === 'check' && <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'fail' && <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'stopped' && <StoppedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === 'ended' && <EndedIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />}
      {runIcon === null && tool.status === 'running' && (
        <BrailleSpinner size="sm" />
      )}
      {runIcon === null && tool.status === 'awaiting-approval' && (
        <QuestionIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
      )}
      {runIcon === null && tool.status === 'complete' && (
        // Skills get the note glyph on success — visually distinct from
        // the generic check used by every other tool, since "skill ran"
        // carries different meaning ("Claude consulted instructions/notes")
        // than "command finished." Failed skills still use the FailIcon.
        // A chatsearch card gets the chat bubble for the same reason (Destin,
        // 2026-08-27 gate, M-row): a tick says "the command exited 0", which
        // is the least interesting thing about a list of past conversations.
        isCompactSkill ? (
          <NoteIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : isChatsearch ? (
          <ChatIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        ) : (
          <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        )
      )}
      {runIcon === null && tool.status === 'failed' && (
        <FailIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
      )}
      {/* P-18: a real 1px divider instead of a typed "|" — takes the theme's
          edge colour and is silent to screen readers. */}
      <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />
      <span className="text-xs font-medium text-fg-2">
        {/* Specialists 1c: a routed child ask that could NOT nest under its
            Task card still says who is asking, so it never reads as the
            parent's own request. */}
        {tool.specialist && tool.status === 'awaiting-approval' ? `${tool.specialist.title} wants to: ` : isAgyHelperAsk(tool) ? 'A helper wants to: ' : ''}
        {display.label}
      </span>
      {display.detail && (
        <span className="text-xs text-fg-muted truncate flex-1 min-w-0">{display.detail}</span>
      )}
      {run?.stale && run.status === 'running' && (
        <Tooltip text="No activity for a while — may be stuck"><span className="shrink-0"><Pill tone="warning">May be stuck</Pill></span></Tooltip>
      )}
      {(runIcon === 'stopped' || runIcon === 'ended') && endedTag(ccBg) && (
        <span className="text-4xs uppercase tracking-wide text-fg-muted shrink-0">{endedTag(ccBg)}</span>
      )}
      {!staticHeader && (
        <span data-testid="tool-card-chevron" className="shrink-0 inline-flex">
          <ChevronIcon className="w-3.5 h-3.5 text-fg-muted" expanded={expanded} />
        </span>
      )}
    </>
  );

  return (
    <div className={`${cardBorder} rounded-lg overflow-hidden ${inGroup ? 'bg-inset' : ''}`} data-tool-use-id={tool.toolUseId}>
      {/* Header */}
      {staticHeader ? (
        <div className={isCompactSkill ? headerClass : 'w-full flex items-center gap-1.5 px-3 py-1.5 text-left select-none'}>{headerContent}</div>
      ) : (
        <button onClick={() => setExpanded(!expanded)} className={headerClass}>
          {headerContent}
        </button>
      )}


      {(isAgyAsk(tool) || expanded) && <AgyAskDetails tool={tool} opened={expanded} />}

      {/* Specialists 1c: the consent envelope for a hire / note / resume /
          stop — what Yes allows, in plain words, ABOVE the buttons and visible
          without expanding the card. Spec §5: approving the launch IS the grant. */}
      {tool.status === 'awaiting-approval' && tool.requestId && tool.toolName === 'Task' && (
        <TaskConsentBlock tool={tool} sessionId={sessionId} />
      )}

      {/* Remote access batch 2 (§7): the ask was answered on another device while
          this client could not see it. Neutral by design — nothing failed and no
          socket closed; the result comes with the transcript or a Refresh. */}
      {tool.status === 'running' && tool.answeredElsewhere && (
        <div className="px-3 pb-2 text-xs text-fg-dim" data-testid="tool-card-answered-elsewhere">
          Answered on the computer; Refresh to see the result
        </div>
      )}

      {/* One-core R6-2: the answer is drawn but the computer has not confirmed it yet. Shown only if the wait is noticeable (a fast link never flashes it). */}
      {tool.status === 'running' && tool.answerPending && <PendingAnswerNote />}

      {/* Permission / AskUserQuestion / ExitPlanMode UI */}
      {tool.status === 'awaiting-approval' && (tool.requestId || tool.expired) && (() => {
        // AskUserQuestion needs its own UI with option selection instead of Yes/No
        const isAskUser = tool.toolName === 'AskUserQuestion' && isValidQuestions(tool.input);
        // ExitPlanMode is Claude Code's own plan menu, not a Yes/No permission —
        // PlanApprovalCard renders the rows that menu is actually showing.
        const isPlanApproval = tool.toolName === 'ExitPlanMode';
        // A KEPT card (the hook socket died, requestId cleared) whose Claude Code
        // menu may still be live. The plan card needs no socket — it answers by
        // typing into the menu — so it keeps working unchanged and settles the
        // card quietly. Every other kept card gets ExpiredApprovalActions.
        // `expired` is only ever set on the Claude Code hook path ('hook-closed');
        // native sessions have no terminal and never keep a card (chat-reducer).
        if (tool.expired || !tool.requestId) {
          const settle = () => {
            if (!sessionId) return;
            const action = { type: 'PERMISSION_CARD_RESOLVED' as const, sessionId, toolUseId: tool.toolUseId };
            dispatch(action);
            (window as any).claude?.remote?.broadcastAction?.(action);
          };
          return isPlanApproval && sessionId
            ? <PlanApprovalCard sessionId={sessionId} onAnswered={settle} />
            : <ExpiredApprovalActions sessionId={sessionId} toolName={tool.toolName} input={tool.input as Record<string, unknown> | undefined} cwd={sessionCwd} onDismiss={settle} />;
        }
        const onRespondedCb = () => {
          if (sessionId && tool.requestId) {
            const action = { type: 'PERMISSION_RESPONDED' as const, sessionId, requestId: tool.requestId };
            dispatch(action);
            (window as any).claude?.remote?.broadcastAction(action);
          }
        };
        // One-core R6-2: a phone answers at once (state/phone-actions.ts); the computer's own window and a helper's ask keep the old path.
        const answerNow = (decision: object): boolean => !!sessionId && !!tool.requestId && !tool.specialist && answerPermission({
          sessionId, requestId: tool.requestId, decision, dispatch,
          tools: () => chatStore.getSession(sessionId).toolCalls,
          broadcast: (a) => (window as any).claude?.remote?.broadcastAction?.(a),
        });
        const onFailedCb = () => {
          if (sessionId && tool.requestId) {
            // 'delivery-failed': the host confirmed the socket is gone, so this
            // must RESOLVE the card — keeping it would pin buttons that cannot
            // work (chat-reducer PERMISSION_EXPIRED).
            const action = {
              type: 'PERMISSION_EXPIRED' as const, sessionId,
              requestId: tool.requestId, reason: 'delivery-failed' as const,
            };
            dispatch(action);
            (window as any).claude?.remote?.broadcastAction(action);
          }
        };
        return isAskUser ? (
          <AskUserQuestionCard
            key={tool.requestId} // WHY: indexes belong to this pending request, never the next one.
            tool={tool}
            requestId={tool.requestId}
            onResponded={onRespondedCb}
            onFailed={onFailedCb}
          />
        ) : isPlanApproval && sessionId ? (
          <PlanApprovalCard
            sessionId={sessionId}
            onAnswered={() => {
              // Claude Code took the answer through its menu. Resolve the card
              // FIRST, so the socket release below cannot come back to this
              // device as "answered elsewhere"…
              onRespondedCb();
              // (A card that became KEPT while the keys went in — Esc and
              // clear-context make Claude Code kill the hook — is rendered by
              // the kept branch above, and PlanApprovalCard calls the LATEST
              // onAnswered, so that branch's settle runs instead of this.)
              // …then release the hook's held socket with NO decision. The relay
              // prints no decision and Claude Code ignores it (measured on
              // 2.1.281: a decision-less hook answer leaves its own menu live and
              // a late one changes nothing). Never a deny here: a deny that beat
              // the keystroke would reject the plan the user just approved.
              if (tool.requestId) {
                (window as any).claude.session.respondToPermission(tool.requestId, {}).catch(() => {});
              }
            }}
          />
        ) : (
          <PermissionButtons
            requestId={tool.requestId}
            custom={ask && { question: ask.question, note: ask.note, body: ask.body, money: ask.money, answer: ask.answer }}
            // A helper's request is click-only — see PermissionButtons.noKeyboard.
            noKeyboard={!!tool.specialist || !!ask?.noKeyboard || !!ask?.money}
            suggestions={tool.permissionSuggestions}
            denyListed={tool.denyListed}
            toolName={tool.toolName}
            external={tool.external}
            specialistName={tool.specialist?.title}
            permissionMode={tool.permissionMode}
            command={typeof (tool.input as any)?.command === 'string' ? (tool.input as any).command : undefined}
            filePath={typeof (tool.input as any)?.file_path === 'string' ? (tool.input as any).file_path : undefined}
            chainsHonoured={tool.chainsHonoured}
            folderName={sessionCwd ? basename(sessionCwd) : undefined}
            // Budget gates are a plain Yes/No "Continue?" — no "Always allow".
            // `tool.external` joins them: the engine forces an ask for every path
            // outside the session folder and never consults the stored rules
            // there, so offering "Always allow" would promise a grant that can
            // never fire. Spec 2026-08-11, finding 3.
            // Specialists 1c: a `task_id` management call (note / resume / stop)
            // grants nothing new, so there is nothing an "Always allow" could
            // remember — and offering it invited a blanket-delegation misread
            // (plan 1b checklist, Test 10).
            //
            // Task 10 / Global Constraint (hire grants — two independent
            // protections). Half (b) USED to hide Always-allow for every hire
            // whose source !== 'builtin'. D2 (2026-08-26) replaces the reason it
            // was hidden rather than removing the protection: the danger was
            // never "a file-defined helper gets a grant", it was "a grant keyed
            // by a NAME survives the file changing under it". The subject now
            // carries the file's content hash (tools/task.ts), so an edit that
            // widens the file's tools no longer matches the old grant — which
            // means the option can safely be offered, and Destin gets the
            // across-projects grant he asked for on helpers in his own folders.
            //
            // What half (b) still enforces, unchanged: DEFAULT-CLOSED while the
            // definition is unknown. `hireDefinition` is undefined until the
            // lookup POSITIVELY resolves (never shown-then-hidden), and an
            // unresolved hire must never be offered a grant optimistically —
            // we would not know which width it was even asking for.
            site={tool.toolName === 'WebFetch' ? siteKeyFor((tool.input as any)?.url) : undefined}
            floorStop={tool.floorStop}
            // `tool.floorStop`: a floor (protected-folder removal, secret file)
            // forced this ask below every rule, so a grant could never skip it.
            suppressAlwaysAllow={!!ask?.noAlways || tool.toolName === 'max_steps' || tool.toolName === 'doom_loop' || tool.external === true
              || !!tool.floorStop
              || (tool.toolName === 'Task' && !!tool.input?.task_id)
              || (tool.toolName === 'Task' && !tool.input?.task_id && !hireDefinition)
              // A hire with no work_dir has NO permission subject at all
              // (tools/task.ts permissionSubject returns undefined), so
              // rememberedRuleFor mints nothing and execute() refuses the call
              // outright. Offering "Always allow" there — with a note promising
              // a width — promises a grant that nothing can keep.
              || (tool.toolName === 'Task' && !tool.input?.task_id && !tool.input?.work_dir)}
            // D2: say what the grant covers. A built-in already behaved this way
            // and its wording is unchanged from what shipped, so no existing
            // card's copy moves. A file-defined helper gets the sentence that
            // matches the subject tools/task.ts will actually build for it.
            alwaysAllowNote={tool.toolName === 'Task' && !tool.input?.task_id && hireDefinition
              // Destin's 2026-08-26/27 copy review: "covers", and the re-ask
              // clause reads from the file's side ("If its file changes").
              ? (hireDefinition.grantScope === 'user'
                  ? "Always allow covers this helper in every project. If its file changes, you'll be asked again."
                  : hireDefinition.grantScope === 'project'
                    ? `Always allow covers this helper in ${grantFolderName(tool.input?.work_dir, sessionCwd)} only, because it is defined inside the project. If its file changes, you'll be asked again.`
                    : undefined)
              : undefined}
            // A non-tool ask has no tool record or phone pending-answer to update: its `answer` is the whole round trip.
            onResponded={ask ? undefined : onRespondedCb}
            onFailed={ask ? undefined : onFailedCb}
            onAnswerNow={ask ? undefined : answerNow}
            answerUnconfirmed={tool.answerUnconfirmed}
          />
        );
      })()}

      {/* The admin password card: this command's sudo is waiting for the
          computer password (design 2026-09-25, status flip 2026-09-26 —
          the card now reads 'awaiting-approval', same as a permission ask,
          so it can't be mistaken for a still-running command). */}
      {tool.status === 'awaiting-approval' && tool.passwordAsk && (
        <AdminPasswordPrompt
          ask={tool.passwordAsk}
          onSubmit={async (password) => {
            const requestId = tool.passwordAsk!.requestId;
            const ok = await window.claude.native.submitAdminPassword(requestId, password);
            // WHY dispatch on false: an expired ask has nothing left on the
            // main side to send a PasswordResolved push for THIS device (the
            // socket it would have delivered to is already gone) — say so
            // locally instead of leaving the field disabled forever (design
            // §2.6: "a card whose ask was withdrawn shows the ask as ended;
            // no field"). A successful submit needs no local dispatch: main's
            // own broker.withdraw() already broadcasts PasswordResolved to
            // every device, this one included.
            // sessionId is absent only in the workbench's standalone tool
            // gallery (?view=tools), which never wires a real IPC call for
            // this to matter — guarded rather than asserted so that view
            // still renders.
            if (!ok && sessionId) dispatch({ type: 'PASSWORD_RESOLVED', sessionId, requestId });
          }}
        />
      )}
      {tool.shellRun?.status === 'running' && tool.shellRun.admin && (
        <AdminRunStrip run={tool.shellRun} sessionId={sessionId} />
      )}

      {/* Expanded details — per-tool parsed views, raw fallback otherwise.
          Skill cards never render a body (the only response is the redundant
          "Launching skill: X" line). */}
      {!staticHeader && expanded && (
        <div data-testid="tool-card-body">
          <ToolBody tool={tool} sessionId={sessionId} />
        </div>
      )}
    </div>
  );
})
