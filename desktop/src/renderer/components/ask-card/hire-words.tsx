import { asString } from '../../utils/tool-input';
import { useDelegatedModels } from '../../hooks/useSpecialists';
import type { DelegatedModelsView, SpecialistDefinitionView, ToolCallState } from '../../../shared/types';
import { Button, Callout } from '../ui';
import { AskFacts } from './AskCard';
import type { AskWords } from '../tool-card/PermissionAsk';
import { nativeModelLabel } from '../../../shared/native-model-label';
import { SPECIALIST_SETTINGS_EVENT } from '../SpecialistModelUnavailable';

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

export interface HireInput {
  input: Record<string, unknown>;
  definition?: SpecialistDefinitionView;
  targetTitle?: string;
  targetRunning?: boolean;
  cwd?: string;
  /** See ToolCallState.automaticModels; absent = not said (an older computer). */
  automaticModels?: ToolCallState['automaticModels'];
  /** Tools this chat's assistant has switched off. */
  blockedTools?: string[];
}

/**
 * The hand-over card's words: approving the launch IS the grant, so say exactly what Yes allows, read from the
 * definition the helper will get, never the model's prose. A `task_id` call grants nothing new.
 */
export function hireWords({ input, definition, targetTitle, targetRunning, cwd, automaticModels, blockedTools }: HireInput): AskWords {
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : undefined;
  const workDir = asString(input.work_dir);
  const where = workDir && workDir !== '.' && workDir !== './' ? workDir : (folder ?? 'this folder');
  const prompt = asString(input.prompt);

  if (asString(input.task_id)) {
    const who = targetTitle ?? 'this specialist';
    const thing = prompt ? <AskFacts rows={[{ name: 'Note', value: prompt }]} /> : undefined;
    if (input.interrupt === true) return { icon: 'person', title: `Stop ${who}?`, why: 'Its work so far is kept, and the assistant can resume it later.', thing };
    return targetRunning === false
      ? { icon: 'person', title: `Send ${who} back to work?`, why: 'It keeps the limits you already approved. Nothing new is granted.', thing }
      : { icon: 'person', title: `Pass a note to ${who}?`, why: 'It reads the note at its next step. Nothing new is granted.', thing };
  }
  if (input.list === true) return { icon: 'person', title: 'Check on the specialists?' };

  const agent = asString(input.agent) || 'specialist';
  const name = definition?.displayName ?? agent;
  // The helper never gets what this chat's assistant has switched off, so the card must not promise it.
  const tools = (definition?.allowedTools ?? []).filter((t) => !blockedTools?.includes(t));
  const canShell = tools.includes('Bash');
  const canEdit = !blockedTools?.includes('Write');
  const looksOnly = definition?.charter === 'read-only' || (!canEdit && !canShell);
  const using = tools.length > 0 ? `, using ${tools.join(', ')}` : '';
  const file = definition?.path ? fileName(definition.path) : undefined;
  const requested = requestedModel(input, definition);

  const doing = [canEdit ? 'edit files' : '', canShell ? 'run commands' : ''].filter(Boolean).join(' and ');
  const can = !definition ? 'Not known: this specialist could not be looked up'
    : looksOnly ? `Read files in ${where}${using}`
    : `${doing.replace(/^./, (c) => c.toUpperCase())} in ${where} without asking again${using}`;
  // Said for every helper, so what it cannot do and what still comes to the person are read together.
  const asks = looksOnly ? `Secrets and anything outside ${where} still come to you.` : `Deleting things, secrets, and anything outside ${where} still come to you.`;
  const cannot = !definition ? '' : looksOnly ? 'Edit files or run commands. ' : !canShell ? 'Run commands. ' : !canEdit ? 'Edit files. ' : '';

  const trust = !definition ? 'Its tools and limits are unknown. Approve only if you know this specialist.'
    : definition.source === 'builtin' ? undefined
    : definition.grantScope === 'project'
      ? 'Its instructions come from a file in this project, not from YouCoded. Only approve it if you trust where this project came from.'
      : "Its instructions come from a file on your device, not from YouCoded. Open the file if you're not sure what it does.";
  const from = !definition || definition.source === 'builtin' ? null
    : definition.source === 'personal' ? `${file} in your specialists folder`
    : definition.grantScope === 'project' ? `.claude/agents/${file} in this project` : `~/.claude/agents/${file}`;

  return {
    icon: 'person',
    title: definition?.source === 'builtin' ? `Hire the ${name}?` : `Hire ${name}?`,
    why: trust,
    thing: (
      <AskFacts rows={[
        { name: 'Task', value: prompt || asString(input.description) },
        { name: 'Can', value: can },
        { name: cannot ? "Can't" : 'Still asks', value: `${cannot}${cannot || !definition ? asks : asks.replace(' still come to you', '')}` },
        !!from && { name: 'From', value: from },
        !!requested && { name: 'Runs on', value: <ModelLine requested={requested} automaticModels={automaticModels} /> },
      ]} />
    ),
  };
}

/** Which model Yes spends on. A tier with no model says so, with the way to choose one, BEFORE the person approves. */
function ModelLine({ requested, automaticModels }: {
  requested: string;
  automaticModels?: ToolCallState['automaticModels'];
}) {
  const [tiers] = useDelegatedModels();
  if (requested === 'parent') return <>This conversation's model</>;
  if (requested !== 'budget' && requested !== 'frontier') return <>{requested}, which the assistant chose</>;
  // Still reading Settings: name the tier and claim nothing else.
  if (!tiers) return <>The {requested} model</>;
  const chosen = tiers[requested];
  if (chosen) return <>The {requested} model from Settings ({chosen.label})</>;
  const automatic = automaticModels?.[requested];
  if (automatic) return <>{nativeModelLabel(automatic) || automatic}, the {requested} model for this chat's provider</>;
  if (!automaticModels) return <>The {requested} model. None is chosen in Settings, so YouCoded picks one for this chat's provider if it can.</>;
  return (
    <Callout tone="warning" compact>
      No {requested} model is chosen, and there is none for this chat's provider, so it will not start.{' '}
      <Button variant="secondary" size="sm" onClick={() => window.dispatchEvent(new CustomEvent(SPECIALIST_SETTINGS_EVENT))}>Choose specialist models</Button>
    </Callout>
  );
}
