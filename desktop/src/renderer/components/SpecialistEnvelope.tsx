import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { asString } from '../utils/tool-input';
import { useDelegatedModels, useSpecialistDefinition, useSpecialistRunByChild } from '../hooks/useSpecialists';
import type { DelegatedModelsView, SpecialistDefinitionView, ToolCallState } from '../../shared/types';
import { Button, Callout } from './ui';
import { nativeModelLabel } from '../../shared/native-model-label';
import { SPECIALIST_SETTINGS_EVENT } from './SpecialistModelUnavailable';

/** ToolCard's entry for the awaiting Task card. cwd is read here because
 *  useSpecialistDefinition is keyed per cwd; without it project specialists are missed. */
export function TaskConsentBlock({ tool, sessionId }: { tool: ToolCallState; sessionId?: string }) {
  // Narrow selector: only this session's cwd.
  const cwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  const agent = asString(tool.input.agent) || undefined;
  const definition = useSpecialistDefinition(cwd, agent);
  const taskId = asString(tool.input.task_id);
  const target = useSpecialistRunByChild(sessionId, taskId || undefined);
  // The lead sentence says the helper's origin, so no separate provenance line.
  return (
    <div className="px-3 pt-2">
      <SpecialistEnvelope
        input={tool.input}
        definition={definition}
        targetTitle={target?.title}
        targetRunning={target ? target.status === 'running' : undefined}
        cwd={cwd}
        automaticModels={tool.automaticModels}
        blockedTools={tool.blockedTools}
      />
    </div>
  );
}

type Tiers = DelegatedModelsView | null;

// Same order as the harness (resolveRequestedModel): the call's model, else the file's, else Budget.
function requestedModel(input: Record<string, unknown>, definition?: SpecialistDefinitionView): string {
  return asString(input.model) || (definition ? definition.modelPreference ?? 'budget' : '');
}

/** An unset tier with nothing to fall back on for this provider: a Yes would only fail. */
function cannotStart(requested: string, tiers: Tiers, automaticModels?: ToolCallState['automaticModels']): boolean {
  return (requested === 'budget' || requested === 'frontier')
    && !!tiers && !tiers[requested] && !!automaticModels && !automaticModels[requested];
}

/** For the buttons under a hire card. `hire` is false for every other card, which then reads nothing. */
export function useHireCannotStart(hire: boolean, tool: ToolCallState, definition?: SpecialistDefinitionView): boolean {
  const [tiers] = useDelegatedModels(hire);
  return hire && cannotStart(requestedModel(tool.input, definition), tiers, tool.automaticModels);
}

/** Last path segment, either separator. */
function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * The consent envelope: approving the launch IS the grant, so say exactly what Yes allows,
 * rendered from the definition the child will get, never the model's prose. A `task_id` call
 * (note, resume, stop) grants nothing new.
 */
export function SpecialistEnvelope({ input, definition, targetTitle, targetRunning, cwd, automaticModels, blockedTools }: {
  input: Record<string, unknown>;
  definition?: SpecialistDefinitionView;
  targetTitle?: string;
  targetRunning?: boolean;
  /** The caller's cwd. */
  cwd?: string;
  /** See ToolCallState.automaticModels; absent = not said (an older computer). */
  automaticModels?: ToolCallState['automaticModels'];
  /** Tools this chat's assistant has switched off. */
  blockedTools?: string[];
}) {
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : undefined;
  const workDir = asString(input.work_dir);
  const where = workDir && workDir !== '.' && workDir !== './' ? workDir : (folder ? `${folder}/` : 'this folder');
  const taskId = asString(input.task_id);
  const [tiers] = useDelegatedModels();

  if (taskId) {
    const who = targetTitle ?? 'this specialist';
    const line = input.interrupt === true
      ? `Yes stops ${who}. Its work so far is kept, and the assistant can resume it later.`
      : targetRunning === false
        ? `Yes sends ${who} back to work with this brief, under the limits you already approved. Nothing new is granted.`
        : `Yes passes this note to ${who} at its next step. Nothing new is granted.`;
    return (
      <div className="rounded-lg border border-edge bg-inset/40 px-3 py-2 text-xs text-fg-dim" data-testid="specialist-envelope">
        {line}
      </div>
    );
  }

  const agent = asString(input.agent) || 'specialist';
  const name = definition?.displayName ?? agent;
  const charter = definition?.charter;
  // The helper never gets what this chat's assistant has switched off, so the card must not promise it.
  const tools = (definition?.allowedTools ?? []).filter((t) => !blockedTools?.includes(t));
  const canShell = tools.includes('Bash');
  const canEdit = !blockedTools?.includes('Write');
  const looksOnly = charter === 'read-only' || (!canEdit && !canShell);
  const file = definition?.path ? fileName(definition.path) : undefined;

  // No Bash grant: never claim it can run commands.
  const scope = looksOnly
    ? <>is being hired with <span className="text-fg-2">read-only</span> access to {where}.</>
    : <>is being hired to <span className="text-fg-2">{canEdit ? `edit files${canShell ? ' and run commands' : ''}` : 'run commands'}</span> in {where}.</>;

  // Origin, charter and folder in one sentence; unknown promises nothing.
  const lead = !definition
    ? <><span className="text-fg-2">{agent}</span> could not be looked up, so its tools and limits are unknown. Approve only if you know this specialist.</>
    : definition.source === 'builtin'
      ? <><span className="text-fg-2">The {name}</span> is built into YouCoded and {scope}</>
      : definition.source === 'personal'
        ? <><span className="text-fg-2">{name}</span> comes from your specialists folder ({file}) and {scope}</>
        : definition.grantScope === 'project'
          ? <><span className="text-fg-2">{name}</span> comes from this project's <span className="text-fg-2">.claude/agents/{file}</span> and {scope}</>
          : <><span className="text-fg-2">{name}</span> comes from your ~/.claude/agents/{file} and {scope}</>;

  // What it may do, then the one thing it can't, with exact tools.
  const capability = looksOnly && charter
    ? <>Cannot edit files or run commands.{tools.length > 0 ? <> It reads and searches using {tools.join(', ')}.</> : null}</>
    : charter === 'read-write'
      ? (canShell
          ? <>Can {canEdit ? 'edit files and run commands' : 'run commands'} without asking again{tools.length > 0 ? <>, using {tools.join(', ')}</> : null}.</>
          : <>Can edit files without asking again{tools.length > 0 ? <>, using {tools.join(', ')}</> : null}. Cannot run commands.</>)
      : null;

  const requested = requestedModel(input, definition);
  const willNotStart = cannotStart(requested, tiers, automaticModels);

  // Amber: instructions YouCoded didn't write. Built-ins get none.
  const trust = !definition || definition.source === 'builtin'
    ? null
    : definition.grantScope === 'project'
      ? 'Its instructions come from a file in this project, not from YouCoded. Only approve it if you trust where this project came from.'
      : "Its instructions come from a file on your device, not from YouCoded. Open the file if you're not sure what it does.";

  // A read-only helper can't delete, so don't list it.
  const footer = looksOnly
    ? `Secrets and anything outside ${where} still come to you.`
    : `Deleting things, secrets, and anything outside ${where} still come to you.`;

  return (
    <div className="rounded-lg border border-edge bg-inset/40 px-3 py-2 text-xs space-y-1" data-testid="specialist-envelope">
      <div className="text-fg-dim">{lead}</div>
      <ul className="list-disc pl-4 space-y-0.5 text-fg-dim">
        {capability && <li>{capability}</li>}
        {requested && !willNotStart && <li><ModelLine requested={requested} tiers={tiers} automaticModels={automaticModels} /></li>}
      </ul>
      {/* A warning is a box of its own, not a bullet. */}
      {willNotStart && <ModelLine requested={requested} tiers={tiers} automaticModels={automaticModels} />}
      {/* Run caveat as a warning notice. */}
      {trust && <Callout tone="warning" compact>{trust}</Callout>}
      <div className="text-fg-muted">{footer}</div>
    </div>
  );
}

/** Which model Yes spends on. A tier with no model says so, with the way to choose one, BEFORE the person approves. */
function ModelLine({ requested, tiers, automaticModels }: {
  requested: string;
  tiers: DelegatedModelsView | null;
  automaticModels?: ToolCallState['automaticModels'];
}) {
  if (requested === 'parent') return <>Runs on this conversation's model.</>;
  if (requested !== 'budget' && requested !== 'frontier') return <>Runs on {requested}, which the assistant chose.</>;
  // Still reading Settings: name the tier and claim nothing else.
  if (!tiers) return <>Runs on the {requested} model.</>;
  const chosen = tiers[requested];
  if (chosen) return <>Runs on the {requested} model from Settings ({chosen.label}).</>;
  const automatic = automaticModels?.[requested];
  if (automatic) return <>Runs on {nativeModelLabel(automatic) || automatic}, the {requested} model for this chat's provider.</>;
  if (!automaticModels) return <>Runs on the {requested} model. None is chosen in Settings, so YouCoded picks one for this chat's provider if it can.</>;
  return (
    <Callout tone="warning" compact>
      No {requested} model is chosen, and there is none for this chat's provider, so it will not start.{' '}
      <Button variant="secondary" size="sm" onClick={() => window.dispatchEvent(new CustomEvent(SPECIALIST_SETTINGS_EVENT))}>Choose specialist models</Button>
    </Callout>
  );
}
