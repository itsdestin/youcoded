// Task — delegate one focused piece of work to a specialist subagent, which works
// independently and reports back once. This is the model-facing half of
// NativeSessionHost.createChild: it checks the request, then hands the spawn to
// the host through ToolServices.specialists.
//
// Attached only when profile.canDelegate is true and the session is not itself a
// specialist child (session-tools.ts's syncTaskTool): delegation depth is capped at 1.
import { z } from 'zod';
import { defineTool } from './registry';
import type { NativeTool, ToolContext, ToolResultPayload } from './types';
import { resolveP, toPosix } from './guards';
import { BUILTIN_ROSTER, type SpecialistRoster, type SpecialistDefinition } from '../specialists/registry';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS, SPECIALIST_SPAWN_BUDGET_PER_SESSION } from '../specialists/limits';
import {
  resolveDelegatedBinding, resolveRequestedModel, DelegatedModelRefused, DelegatedModelUnavailable,
} from '../specialists/delegated-models';
import { slugifyId } from '../specialists/definition-files';
import type { CatalogModel, ModelBinding } from '../../../shared/provider-types';

// A specialist has no access to the parent conversation, so a one-line prompt
// leaves it to guess the brief. A length floor, not a quality bar.
const MIN_PROMPT_LENGTH = 40;

// Placeholder prompts (TODO, "task 1", unexpanded template markers, which padded
// can clear the floor) are refused. Matched against the whole trimmed prompt only:
// per line would catch a real brief that contains a "TODO:" note.
const PLACEHOLDER_RE = /^(?:todo|tbd|task ?\d*|fixme|<[^>]*>|\{\{[^}]*\}\}|\.{3}|xxx+)[.!]?$/i;

// A foreign task_id and a nonexistent one must read identically, so the wording
// can never be used to probe for another session's child ids.
const REFUSED_NOT_OWN_CHILD = 'Refused: that task_id does not belong to a specialist of this session.';

// One function for the new-spawn and resume reservations, so their wording cannot drift.
function reservationRefusalText(reservation: { reason: 'writer-busy' } | { reason: 'at-capacity'; max: number }): string {
  if (reservation.reason === 'writer-busy') {
    return 'Refused: another specialist with write access is running under this session. '
      + 'Wait for it to finish, or delegate to a read-only specialist (e.g. explorer, researcher, reviewer) instead.';
  }
  // reservation.max is the ceiling actually enforced (a local session's cap can be
  // lower than the hosted constant), so never hardcode it.
  return `Refused: this session is at capacity (max ${reservation.max} concurrent specialists). `
    + 'Wait for one of the running specialists to finish before starting another.';
}

/** A new hire's fixed refusals: everything that can be judged from the call alone. */
function checkBrief(args: TaskArgs, roster: SpecialistRoster):
  { refusal: string } | { specialist: SpecialistDefinition; workDir: string; description: string; prompt: string } {
  const { agent, work_dir: workDir, description, prompt } = args;
  if (!agent || !workDir || !description || !prompt) {
    return {
      refusal: 'Starting a new specialist needs "agent", "work_dir", "description", and "prompt". '
        + 'Omit all four and pass "task_id" instead to steer, resume, or interrupt a specialist you already started.',
    };
  }
  const specialist = roster.resolve(agent);
  if (!specialist) {
    const available = roster.list().map((s) => s.id).join(', ');
    return { refusal: `Unknown specialist "${agent}". Available specialists: ${available}.` };
  }
  const trimmed = prompt.trim();
  if (trimmed.length < MIN_PROMPT_LENGTH) {
    return {
      refusal: `That prompt is too short to be a self-contained brief (needs at least ${MIN_PROMPT_LENGTH} characters). `
        + 'The specialist has no access to this conversation — include what to do, relevant file paths, and what "done" looks like.',
    };
  }
  if (PLACEHOLDER_RE.test(trimmed)) {
    return {
      refusal: 'That prompt looks like an unexpanded placeholder. Write the actual self-contained brief: '
        + 'what to do, relevant paths, what "done" looks like.',
    };
  }
  return { specialist, workDir, description, prompt };
}

// Built per tool instance: the specialist roster differs by project folder.
function buildSchema(roster: SpecialistRoster) {
  return z.object({
    // Optional because a task_id call needs none of these; execute() enforces
    // "required unless task_id is set" with a typed refusal.
    description: z.string().optional().describe(
      'A short (3-6 word) label for this delegated task, shown in the launch card (e.g. "Find the auth bug"). '
      + 'Required when starting a new specialist; omit when managing one by task_id.',
    ),
    prompt: z.string().optional().describe(
      'Starting a new specialist: the complete, self-contained brief — it has NO access to this conversation, '
      + 'so include everything it needs: what to do, relevant file paths, and what "done" looks like. '
      + 'Managing one by task_id: the steer message, or its next brief on resume. Omit only when interrupt is true.',
    ),
    agent: z.string().optional().describe(
      `Which specialist to run. One of: ${roster.list().map((s) => s.id).join(', ')}. `
      + 'Required when starting a new specialist; omit when managing one by task_id — the specialist type follows the task_id.',
    ),
    work_dir: z.string().optional().describe(
      'The directory the specialist works in — usually the project root you are working in. '
      + 'Passing a subdirectory narrows what the specialist can read (and, for a read-write specialist, edit). '
      + 'Required when starting a new specialist; omit when managing one by task_id.',
    ),
    // On a task_id resume it applies to the resumed run.
    background: z.boolean().optional().describe(
      'Set true only when you have other useful, non-overlapping work to do while the specialist runs; the report is '
      + 'delivered to you when it finishes. If you would only be waiting for it, leave this false and let the report '
      + 'come back as this call\'s result. On a task_id resume, applies to the resumed run.',
    ),
    // Not read on a task_id call (the child keeps its model). The regex refuses
    // fragments of the model's own JSON (e.g. `budget}},{`) at the schema, where
    // the error names the field.
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@\/-]*$/, 'model must be "budget", "frontier", "parent", or a model id (letters, digits, . _ : @ / -)').optional().describe(
      'Optional: "budget" or "frontier" to use the user\'s selection or a provider-matched automatic default, '
      + '"parent" to deliberately use this conversation\'s model, or a specific model id — only name a specific '
      + 'model when the user asked for it. Omit for the safe automatic budget tier. Not used with task_id — a '
      + 'resumed specialist keeps its own model.',
    ),
    // Semantics are in TASK_ID_DOCTRINE below.
    task_id: z.string().optional().describe(
      'The task_id from an earlier launch, to manage that specialist instead of starting a new one. If it is '
      + 'still RUNNING, "prompt" is delivered as a steer at its next natural pause. If it has FINISHED or was '
      + 'INTERRUPTED, it resumes — its state is rebuilt cold from its own transcript — with "prompt" as its next '
      + 'brief, foreground or background per "background". Combine with interrupt: true to cancel it instead (no '
      + '"prompt" needed). A task_id that is not one of THIS conversation\'s own specialists is refused, whether it '
      + "belongs to a different conversation or never existed at all — you can only manage specialists you yourself started.",
    ),
    interrupt: z.boolean().optional().describe('With task_id: cancel that specialist instead of steering or resuming it.'),
    // The model asks for this list; it is not injected every turn.
    list: z.boolean().optional().describe(
      'Alone, with no other fields: list this conversation\'s specialists (running, finished with report pending, failed, '
      + 'interrupted) and its background commands, with their state. Ask once when you need it — never in a loop; you are '
      + 'told when a report or a command finishes.',
    ),
  }).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped
}

type TaskArgs = z.infer<ReturnType<typeof buildSchema>>;

// This enumeration is also the consent text a user sees on the envelope ask.
// Each line names the specialist's tools and whether it has a shell, or a model
// hires a helper with no Bash to "run" something.
function charterLabel(s: { charter: string; allowedTools: readonly string[] }): string {
  const hasShell = s.allowedTools.includes('Bash');
  // An assistant with "Change files" off leaves a read-write definition without Write or Edit.
  const canEdit = s.allowedTools.includes('Write') || s.allowedTools.includes('Edit');
  if (s.charter === 'read-write' && canEdit) return hasShell ? 'can edit files and run commands' : 'can edit files';
  return hasShell ? 'read-only, can run commands' : 'read-only';
}
function describeSpecialists(roster: SpecialistRoster): string {
  const specialists = roster.list();
  const lines = specialists
    .map((s) => {
      const hasShell = s.allowedTools.includes('Bash');
      // The user calls their own by its name, which a rename leaves unlike the id. Theirs only: a repo's
      // name is uncapped text that would repeat every turn.
      const called = s.source === 'personal' && slugifyId(s.displayName) !== s.id ? `, called "${s.displayName.slice(0, 60)}"` : '';
      return `- ${s.id}${called} (${charterLabel(s)}; tools: ${s.allowedTools.join(', ')}${hasShell ? '' : ' — no shell'}): ${s.description}`;
    });
  const shellOwners = specialists.filter((s) => s.allowedTools.includes('Bash')).map((s) => s.id);
  const shellRule = shellOwners.length === 1
    ? `Only the ${shellOwners[0]} can run shell commands — a job that needs a command run must go to it, even if the job is otherwise read-only.`
    : shellOwners.length === 0
      ? 'None of your specialists can run shell commands — none of them can be given a job that needs one.'
      : `Only ${shellOwners.join(', ')} can run shell commands — a job that needs a command run must go to one of them.`;
  return `${lines.join('\n')}\n${shellRule}`;
}

// A specialist cannot ask follow-up questions (child-ask-router.ts denies
// AskUserQuestion), so the caller must put everything in one brief. The when-not
// rules and limits stop over-delegating and steer-to-poll.
const DOCTRINE =
  'Most work is faster done yourself. Delegate only a self-contained job that also meets one of these: '
  + 'it would fill your context with file contents or search output you only need the conclusion of; '
  + 'it can run while you do something else; or it needs a fresh, unbiased read (a review). '
  + 'Do not delegate a single lookup you could do with one Read, Grep or Glob, a quick edit to a file you have '
  + 'already read, a question that needs the user\'s answer, or the very next step your own work is blocked on.\n'
  + 'Specialists work independently and report back once; give each specialist a complete, self-contained brief — '
  + 'they cannot ask you a follow-up question. Once you have delegated a job, do not also do it yourself, and do not '
  + 'send status requests: the report arrives on its own. When nothing else is left for you to do, tell the user '
  + 'what is still running and end your turn.\n'
  + `Limits: up to ${HOSTED_MAX_CONCURRENT_SPECIALISTS} specialists run at once (fewer on a local engine), only one `
  + 'of them may edit files, specialists cannot start specialists, and each conversation has a budget of '
  + `${SPECIALIST_SPAWN_BUDGET_PER_SESSION} launches. Independent read-only specialists can be started in the same turn.`;

// "End your turn": told to keep working, the model polls the helper and redoes
// its search itself.
const BACKGROUND_ACK =
  'Their report will be delivered to you when they finish — do not wait, poll, or send status requests, and do not '
  + 'redo the job yourself. Continue with work that does not depend on it; when nothing else is left, tell the user '
  + 'what is still running and end your turn. Task with list: true shows what is still running, specialists and background commands alike — once, if you need it.';

// In the tool description so the model learns the four outcomes before hitting them.
const TASK_ID_DOCTRINE =
  'To manage a specialist you already started, pass its task_id instead of agent/work_dir/description:\n'
  + "- Still running: \"prompt\" is delivered as a steer at its next natural pause.\n"
  + '- Finished or interrupted: it resumes — state rebuilt cold from its own transcript — with "prompt" as its '
  + 'next brief, foreground or background per "background".\n'
  + '- Add interrupt: true to cancel it instead (no "prompt" needed).\n'
  + "- A task_id that isn't one of THIS conversation's own specialists is refused the same way whether it "
  + 'belongs to another conversation or never existed — you can only manage specialists you yourself started.';

// The caller (session-tools.ts's syncTaskTool) builds this fresh every turn with
// the session's per-folder roster, which can change between turns.
// `sessionCwd` is the session's folder: a relative work_dir must resolve against
// it, not process.cwd(), or a remembered grant names the wrong folder and could
// travel between projects. createChild resolves the same way.
export function createTaskTool(
  rawRoster: SpecialistRoster = BUILTIN_ROSTER,
  sessionCwd?: string,
): NativeTool<TaskArgs> {
  // Resolve once per id for the life of this tool instance (one turn): resolve()
  // reads live catalog state, which can reload while a consent card is up, so
  // the definition that spawns must be the one the user approved.
  const memo = new Map<string, SpecialistDefinition | undefined>();
  const roster: SpecialistRoster = {
    list: () => rawRoster.list(),
    resolve: (id) => {
      if (!memo.has(id)) memo.set(id, rawRoster.resolve(id));
      return memo.get(id);
    },
  };
  return defineTool<TaskArgs>({
    name: 'Task',
    description:
      'Delegate one focused piece of work to a specialist subagent. The specialist works independently '
      + "and reports back when it's done. Available specialists:\n"
      + describeSpecialists(roster) + '\n\n' + DOCTRINE + '\n\n' + TASK_ID_DOCTRINE,
    // Small local models: ids and charter only.
    shortDescription:
      'Delegate a focused task to a specialist subagent. Specialists: '
      + roster.list().map((s) => `${s.id} (${charterLabel(s)}${s.allowedTools.includes('Bash') ? '' : ', no shell'})`).join(', '),
    inputSchema: buildSchema(roster),
    // The consent ask's subject, and byte-exact what "Always allow" remembers
    // (harness-session.ts's rememberedRuleFor), so this shape is the whole width
    // of a grant. A grant must never cross charters.
    //   builtin -> `${charter}:${workDir}`
    //   user    -> `${charter}:file:${id}@${fp}`  (no work dir: covers every project)
    //   project -> `${charter}:${workDir}:file:${id}@${fp}`  (another repo's file of
    //              the same name must not inherit the approval)
    // `file:` keeps a built-in's grant from auto-hiring a helper a repo shipped.
    // `@${fp}` is the content hash: editing the file re-asks the user.
    // work_dir is resolved (resolveP + toPosix, which keeps case for display) so
    // '.', './x' and the absolute form share one rule. A task_id call may omit it:
    // the subject is then undefined (tool-name-only matching).
    permissionSubject: (a) => {
      if (!a.work_dir) return undefined;
      const specialist = a.agent ? roster.resolve(a.agent) : undefined;
      const workDir = toPosix(resolveP(a.work_dir, sessionCwd ?? process.cwd()));
      if (!specialist) return workDir;
      if (specialist.grantScope === 'builtin') return `${specialist.charter}:${workDir}`;
      // Only a hand-built definition lacks a fingerprint; 'unverified' never equals
      // a real hash, so grants never cross between the two.
      const fp = specialist.fingerprint ?? 'unverified';
      return specialist.grantScope === 'user'
        ? `${specialist.charter}:file:${specialist.id}@${fp}`
        : `${specialist.charter}:${workDir}:file:${specialist.id}@${fp}`;
    },
    moreHint: 'narrow the brief, pick a different specialist, or split the work across more than one Task call',
    async refuseBeforeAsking(args) {
      if (args.list || args.task_id) return null;
      const brief = checkBrief(args, roster);
      return 'refusal' in brief ? brief.refusal : null;
    },
    async execute(args, ctx: ToolContext): Promise<ToolResultPayload> {
      const services = ctx.services?.specialists;
      if (!services) {
        // A wiring gap, not a model mistake; both branches below need services.
        return { text: 'Task failed: no specialist services are wired for this session (configuration error).', isError: true };
      }
      const parentId = ctx.sessionId;
      if (args.list) {
        const status = services.listStatus(parentId);
        return { text: status ?? 'No specialists or background commands are running or awaiting delivery in this conversation.' };
      }

      // ---- task_id management (steer/resume/interrupt an existing child),
      // before the spawn path: its checks only apply to starting something new. ----
      if (args.task_id) {
        const taskId = args.task_id;

        // interrupt is checked before steer/resume.
        if (args.interrupt) {
          const result = services.interruptSpecialist(parentId, taskId);
          if (result.status === 'not-yours') return { text: REFUSED_NOT_OWN_CHILD, isError: true };
          if (result.status === 'not-running') {
            return {
              text: `task_id ${taskId} is not currently running — there is nothing to interrupt. `
                + 'Call Task again with the same task_id and no "interrupt" to resume it instead.',
              isError: true,
            };
          }
          return { text: `Interrupted ${result.title}${result.description ? ` — it was: ${result.description}` : ''}.` };
        }

        // Steer and resume need a prompt; interrupt does not.
        if (!args.prompt?.trim()) {
          return {
            text: 'Steering or resuming a specialist needs "prompt" — the message to deliver, or its next brief. '
              + 'Omit "prompt" only when interrupt is true.',
            isError: true,
          };
        }
        const trimmedPrompt = args.prompt.trim();

        const steerResult = services.steerSpecialist(parentId, taskId, trimmedPrompt);
        if (steerResult.status === 'not-yours') return { text: REFUSED_NOT_OWN_CHILD, isError: true };
        if (steerResult.status === 'ok') {
          return { text: `Steer delivered to ${steerResult.title}.` };
        }

        // Not running: resume it. The specialist comes from the ledger's recorded
        // agentType, never from args.agent.
        const specialist = roster.resolve(steerResult.agentType);
        if (!specialist) {
          return {
            text: `Refused: the specialist type "${steerResult.agentType}" that ${taskId} was running is no longer `
              + 'available — it may have been removed from the roster.',
            isError: true,
          };
        }

        // A resumed child takes a reservation like a new spawn, writer lock included.
        const reservation = services.reserve(parentId, { writer: specialist.charter === 'read-write' });
        if (!reservation.ok) return { text: reservationRefusalText(reservation), isError: true };

        if (args.background) {
          try {
            const result = await services.resumeSpecialist(parentId, {
              childId: taskId, prompt: trimmedPrompt, background: true,
              parentToolCallId: ctx.toolCallId ?? '', reservation: reservation.token,
            });
            if (result.status === 'not-yours') {
              services.release(reservation.token);
              return { text: REFUSED_NOT_OWN_CHILD, isError: true };
            }
            if (result.status === 'still-running') {
              services.release(reservation.token);
              return { text: `${taskId} started running again before this resume could take effect — nothing to do.`, isError: true };
            }
            // The definition changed since consent.
            if (result.status === 'definition-changed') {
              services.release(reservation.token);
              return { text: `The definition file for "${result.agentType}" has changed since this specialist was hired, so resuming would run a version the user never approved. Hire it again with a fresh Task call (no task_id) — that goes through the user's consent card — or continue the work yourself.`, isError: true };
            }
            // Background resume: the detached chain owns the reservation now. The
            // 'ok' check below only narrows the type.
            if (result.status === 'ok') throw new Error(`resumeSpecialist returned a foreground result for a background request (task_id ${taskId}) — this is a host bug, not a refusal.`);
            return {
              text: `${result.title} (${specialist.id}) is now working in the background (task_id: ${result.childId}). `
                + BACKGROUND_ACK,
            };
          } catch (err: any) {
            services.release(reservation.token);
            return { text: `The ${specialist.displayName} specialist failed to resume in the background: ${err?.message ?? String(err)}`, isError: true };
          }
        }

        try {
          const result = await services.resumeSpecialist(parentId, {
            childId: taskId, prompt: trimmedPrompt, background: false,
            parentToolCallId: ctx.toolCallId ?? '', reservation: reservation.token,
          });
          if (result.status === 'not-yours') return { text: REFUSED_NOT_OWN_CHILD, isError: true };
          if (result.status === 'still-running') {
            return { text: `${taskId} started running again before this resume could take effect — nothing to do.`, isError: true };
          }
          if (result.status === 'definition-changed') {
            return { text: `The definition file for "${result.agentType}" has changed since this specialist was hired, so resuming would run a version the user never approved. Hire it again with a fresh Task call (no task_id) — that goes through the user's consent card — or continue the work yourself.`, isError: true };
          }
          // Narrows the type.
          if (result.status === 'ok-background') throw new Error(`resumeSpecialist returned a background result for a foreground request (task_id ${taskId}) — this is a host bug, not a refusal.`);
          return { text: result.report };
        } catch (err: any) {
          return { text: `The ${specialist.displayName} specialist failed to resume: ${err?.message ?? String(err)}`, isError: true };
        } finally {
          services.release(reservation.token);
        }
      }

      // ---- Starting a new specialist. ----
      const brief = checkBrief(args, roster);
      if ('refusal' in brief) return { text: brief.refusal, isError: true };
      const { specialist, workDir, description, prompt } = brief;

      // Omission means Budget; only an explicit `parent` skips catalog resolution.
      const requestedModel = resolveRequestedModel(args.model, specialist.modelPreference);
      let resolvedBinding: ModelBinding | undefined;
      // Outside the `if` so the model record below can read `fellBack`.
      let resolution: { binding: ModelBinding; fellBack: boolean; reason?: string } | undefined;
      if (requestedModel !== 'parent') {
        if (!ctx.binding) {
          return { text: 'Task failed: no model binding is wired for this session (configuration error).', isError: true };
        }
        const models = ctx.services?.models;
        if (!models) {
          return { text: 'Task failed: no model catalog is wired for this session (configuration error).', isError: true };
        }
        // Only an unset tier fetches the catalog: a curated default must be confirmed
        // live, a saved user override must not wait on a network refresh.
        const needsCatalog = typeof requestedModel === 'object'
          || !models.designated.get(requestedModel);
        const catalog: CatalogModel[] | null = needsCatalog
          ? (await models.catalog()) ?? null
          : null;
        try {
          resolution = resolveDelegatedBinding({
            requested: requestedModel, parent: ctx.binding, designated: models.designated, catalog,
          });
        } catch (err) {
          // A user-named model that can't be confirmed is never silently replaced.
          // Anything else is a bug: rethrow.
          if (err instanceof DelegatedModelRefused || err instanceof DelegatedModelUnavailable) {
            return { text: err.message, isError: true };
          }
          throw err;
        }
        resolvedBinding = resolution.binding;
      }

      // The model actually used, for the run record. The raw id is the only honest
      // label here; Settings resolves display names.
      const modelLabel = resolvedBinding?.modelId ?? ctx.binding?.modelId;
      const model = modelLabel
        ? {
            label: modelLabel,
            via: requestedModel === 'parent' ? 'parent' as const : typeof requestedModel === 'object' ? 'named' as const : requestedModel,
            fallback: !!resolution?.fellBack,
          }
        : undefined;

      // One synchronous reserve-or-refuse for the writer lock and the slot: parallel
      // Task calls could otherwise both pass a check before either set the lock.
      const reservation = services.reserve(parentId, { writer: specialist.charter === 'read-write' });
      if (!reservation.ok) return { text: reservationRefusalText(reservation), isError: true };

      // Per-conversation lifetime budget, a runaway-loop backstop. Spent after the
      // slot is reserved so a "busy" refusal does not burn a launch.
      if (!services.trySpendSpawnBudget(parentId)) {
        services.release(reservation.token);
        return {
          text: `Refused: this conversation has reached its specialist budget (${SPECIALIST_SPAWN_BUDGET_PER_SESSION}). `
            + 'This is a runaway guard — the user can start a fresh conversation to continue delegating.',
          isError: true,
        };
      }

      // Background: once spawnBackground returns, the detached chain owns the
      // reservation and releases it. So this path must not share the foreground's
      // `finally`; only a thrown launch releases here.
      if (args.background) {
        try {
          const { childId, title } = await services.spawnBackground(parentId, {
            specialist,
            prompt,
            workDir,
            parentToolCallId: ctx.toolCallId ?? '',
            description,
            token: reservation.token,
            // Same resolved binding as foreground, or createChild inherits the
            // parent's model while the record says otherwise.
            ...(resolvedBinding ? { binding: resolvedBinding } : {}),
            ...(model ? { model } : {}),
          });
          return {
            text: `${title} (${args.agent}) is now working in the background (task_id: ${childId}). ${BACKGROUND_ACK}`,
          };
        } catch (err: any) {
          services.release(reservation.token);
          // Relay the real thrown message, never a guessed cause.
          return { text: `The ${specialist.displayName} specialist failed to start in the background: ${err?.message ?? String(err)}`, isError: true };
        }
      }

      try {
        const { report } = await services.spawn(parentId, {
          specialist,
          prompt,
          workDir,
          parentToolCallId: ctx.toolCallId ?? '',
          description,
          token: reservation.token,
          ...(resolvedBinding ? { binding: resolvedBinding } : {}),
          ...(model ? { model } : {}),
        });
        return { text: report };
      } catch (err: any) {
        // Always resolve a tool result. err.message already names the child id
        // when one was minted.
        return { text: `The ${specialist.displayName} specialist failed: ${err?.message ?? String(err)}`, isError: true };
      } finally {
        // Sole owner of the release: the tool reserves, spawnSpecialist only binds
        // the reservation to the childId.
        services.release(reservation.token);
      }
    },
  });
}
