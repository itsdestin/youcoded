import React, { useState } from 'react';
import { CLOSE_PROMPT_SUPPRESS_KEY } from '../CloseSessionPrompt';
import { shareSetting } from '../../state/shared-settings';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import { unavailableReason, useAvailabilityData, type AvailabilityData } from '../model/availability';
import { startingModel } from '../NewSessionForm';
import { getCapabilities } from '../../platform';
import EveryChatInstructionsRow from './EveryChatInstructionsRow';
import { RECOMMENDED_MODELS_HIDDEN_KEY } from '../../../shared/recommended-models';
import PermissionsSection from '../PermissionsSection';
import SpecialistsSection, { SPECIALISTS_EXPLAINER_INTRO, SPECIALISTS_EXPLAINER_SECTIONS } from '../SpecialistsSection';
import LinkedAgentsSection from '../LinkedAgentsSection';
import { PERMISSIONS_EXPLAINER_INTRO, PERMISSIONS_EXPLAINER_SECTIONS } from '../permissions/permissions-explainer';
import type { ExplainerSection } from '../SettingsExplainer';
import {
  ClaudeCodeBlock, ChatGptBlock, OpenRouterBlock, LocalModelsBlock, SearchProvidersBlock,
  LOCAL_MODELS_INFO,
} from '../ModelProviderBlocks';
import { AntigravityBlock } from '../AntigravityBlock';
import { CloudUsageSection } from '../usage/CloudUsageSection';
import { useAgySetUp } from '../../hooks/useAgySetUp';
import SkipPermissionsSection, { type PermissionOverrides } from './SkipPermissionsSection';
import SessionMessagesSection from './SessionMessagesSection';
import AssistantStylesSection from '../AssistantStylesSection';
import FolderSwitcher from '../FolderSwitcher';
import { featureWorks } from '../../feature-gate';
import ReadAloudVoice from './ReadAloudVoice';
import VoiceVocabularyRow from './VoiceVocabularyRow';
import SessionNaming from './SessionNaming';
import SavedContextSettings from './SavedContextSettings';
import SpendPauseRow from './SpendPauseRow';
import { useSavedNumber } from './useSavedNumber';
import { ErrorState, FieldError, FieldRow, SettingRow, Toggle, TypeableSelect } from '../ui';
import BrowserSettings, { BROWSER_INFO } from '../browser/BrowserSettings';
import { GlobeIcon } from '../Icons';
import ConnectionsSection, { CONNECTIONS_INFO } from '../ConnectionsSection';
import { defaultRuntime, loadLastBinding } from '../RuntimeBinding';

// The pages of Assistant settings, one flat list.

export type PageId = 'general' | 'cloud' | 'local' | 'assistants' | 'permissions' | 'specialists' | 'connections' | 'browser';

export interface AssistantDefaults {
  skipPermissions: boolean;
  model: string;
  projectFolder: string;
  /** Stored on users' machines; no longer editable here. */
  permissionOverrides?: PermissionOverrides;
  /** One default across providers; the Claude alias (`model`) is the fallback. */
  startModel?: ModelChoice;
  /**
   * The picker's displayed words for `startModel`, so the row can name it without a catalog
   * lookup.
   */
  startModelLabel?: { provider: string; model: string };
}
export type DefaultsUpdate = Partial<AssistantDefaults>;

interface PageContext {
  defaults: AssistantDefaults;
  onDefaultsChange: (updates: DefaultsUpdate) => void;
  cwd?: string;
  onOpenClaudePreferences?: () => void;
  /** Closes the panel, for a hand-off to another dialog. */
  onClosePanel: () => void;
  goTo: (id: PageId) => void;
}

export interface PageDef {
  id: PageId;
  label: string;
  icon: React.ReactNode;
  info?: { label: string; body: React.ReactNode };
  /** A full-page explainer the (i) flips to. */
  explainer?: { intro: string; sections: ExplainerSection[] };
  /** Needs a backend with native sessions. */
  needsNative?: boolean;
  /** Only the computer's own window has a browser. */
  needsBrowser?: boolean;
  /** A phone's own backend cannot run a local model; a phone managing a computer still sees it. */
  hiddenOnPhone?: boolean;
  render: (ctx: PageContext) => React.ReactNode;
}

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
const Icon = ({ children }: { children: React.ReactNode }) => (
  <svg className="w-4 h-4" viewBox="0 0 24 24" {...stroke} aria-hidden>{children}</svg>
);

const CLAUDE_LABELS: Record<string, string> = { haiku: 'Haiku', sonnet: 'Sonnet', 'opus[1m]': 'Opus', fable: 'Fable' };

/** The default model: `startModel`, else what the new-session form will really open on. */
export function startChoice(defaults: AssistantDefaults): ModelChoice {
  if (defaults.startModel) return defaults.startModel;
  // With no saved model a new chat opens on setup's assistant, which may be Antigravity.
  if (defaultRuntime() === 'antigravity') return { runtime: 'antigravity' };
  // Same two reads the new-session form makes, so this row matches it.
  if (defaultRuntime() === 'native') {
    const last = loadLastBinding();
    if (last) return { runtime: 'native', providerId: last.providerId, modelId: last.modelId };
  }
  // A full id is folded to its alias so the picker can show the row.
  const m = defaults.model || 'sonnet';
  const alias = m in CLAUDE_LABELS ? m : (Object.keys(CLAUDE_LABELS).find((a) => m.includes(a.replace('[1m]', ''))) ?? 'sonnet');
  return { runtime: 'claude', alias };
}

/** What a new chat really opens on with nothing picked, as the new-session form decides it; null = nothing here can run. */
export function fallbackChoice(defaults: AssistantDefaults, d: AvailabilityData & { loaded: boolean }): ModelChoice | null {
  const choice = startChoice(defaults);
  if (defaults.startModel || !d.loaded) return choice;
  const last = loadLastBinding();
  switch (defaultRuntime()) {
    case 'native': {
      // As useNativeBinding reads it: the remembered provider, else the first ready one; with no model
      // remembered (setup saves the provider alone) that provider's first. Never another engine.
      const p = d.providers.find((x) => x.ready && (!last || x.id === last.providerId));
      const modelId = last?.modelId || d.catalog.find((c) => c.providerId === p?.id)?.id;
      if (!p || !modelId) return null;
      const own: ModelChoice = { runtime: 'native', providerId: p.id, modelId };
      return unavailableReason(own, d) ? null : own;
    }
    case 'antigravity':
      // The form stays on Antigravity and says why when it cannot start.
      return choice;
    case 'claude':
      break;
  }
  if (!unavailableReason(choice, d)) return choice;
  if (!getCapabilities().nativeSessions) return null;
  const m = startingModel(d.providers, d.catalog, last);
  return m ? { runtime: 'native', providerId: m.providerId, modelId: m.id } : null;
}

/** One line for the Settings row; native choices carry their stored words. */
export function startSummary(defaults: AssistantDefaults, labels?: Map<string, { provider: string; model: string }>): string {
  const c = startChoice(defaults);
  if (c.runtime === 'claude') return `Claude Code · ${CLAUDE_LABELS[c.alias] ?? 'Sonnet'}`;
  if (c.runtime === 'antigravity') return c.modelId && defaults.startModelLabel ? `Antigravity · ${defaults.startModelLabel.model}` : 'Antigravity';
  // Stored words, then the caller's map, then the raw id (only for older saved defaults).
  const stored = defaults.startModelLabel;
  if (stored) return `${stored.provider} · ${stored.model}`;
  const known = labels?.get(`${c.providerId}/${c.modelId}`);
  return known ? `${known.provider} · ${known.model}` : c.modelId;
}

function ProjectFolderRow({ defaults, onDefaultsChange }: PageContext) {
  // The same project picker as the new-session form. `autoSelect={false}`: looking at a settings
  // row must never write a default.
  return (
    <FieldRow
      title="Default project folder"
      hint="This folder will be pre-filled when you start a new conversation, but you may still choose another at any time."
    >
      <FolderSwitcher
        value={defaults.projectFolder}
        onChange={(path) => onDefaultsChange({ projectFolder: path })}
        autoSelect={false}
        panelMatchesTrigger
      />
    </FieldRow>
  );
}

const STEP_GUARD_OPTIONS = [
  { value: '', label: 'None' },
  ...Array.from({ length: 10 }, (_, index) => ({ value: String((index + 1) * 10), label: `${(index + 1) * 10} steps` })),
];

function parseStepGuard(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function StepGuardRow() {
  const api = window.claude.native;
  const { saved, loading, disabled, ioError, validationError, save, retry, reject } = useSavedNumber({
    read: api.getStepGuard, write: api.setStepGuard,
    loadFailed: "The step guard couldn't be loaded.",
    saveFailed: "The step guard couldn't be saved. Your previous setting is kept.",
  });
  const commit = (raw: string): boolean => {
    if (raw === '') { save(null); return true; }
    const value = parseStepGuard(raw);
    if (value === null) {
      reject('Enter a positive whole number, or choose None.');
      return false;
    }
    save(value);
    return true;
  };
  return <FieldRow title="Step guard" hint="Pauses a reply after this many rounds of using tools. Several tools used at once count as one round. Other safety checks still apply. Choose None to run without this pause.">
    <TypeableSelect aria-label="Step guard" options={STEP_GUARD_OPTIONS} value={saved === null ? '' : String(saved)} onCommit={commit} disabled={disabled} />
    {loading && <p className="text-3xs text-fg-muted">Loading…</p>}
    {validationError && <FieldError as="p">{validationError}</FieldError>}
    {ioError && <ErrorState variant="inline" message={ioError} onRetry={retry} />}
  </FieldRow>;
}

function GeneralPage(ctx: PageContext) {
  const { defaults, onDefaultsChange } = ctx;
  // A default that cannot run now is NEVER erased. The new-session form stays silent; this is
  // the one place that says it is being ignored.
  const avail = useAvailabilityData();
  // Offer Antigravity models where it is set up, so a saved one can be re-chosen.
  const agySetUp = useAgySetUp();
  // Only a default the person picked: the fallback shown before any pick is not "their choice".
  const defaultReason = avail.loaded && defaults.startModel ? unavailableReason(defaults.startModel, avail) : null;
  const shown = fallbackChoice(defaults, avail);
  // A UI preference, so localStorage, not sessionDefaults.
  const [closePromptDisabled, setClosePromptDisabled] = useState(
    () => localStorage.getItem(CLOSE_PROMPT_SUPPRESS_KEY) === '1',
  );
  // Absent = recommendations shown.
  const [recommendedDisabled, setRecommendedDisabled] = useState(
    () => localStorage.getItem(RECOMMENDED_MODELS_HIDDEN_KEY) === '1',
  );

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <FieldRow
          title="Default model"
          hint="This model will be pre-filled in the model picker, but you may still switch models at any time."
        >
          <ModelPicker
            value={shown}
            emptyLabel="No default yet"
            includeAntigravity={agySetUp}
            // '' = the shared FIELD default: this card is translucent level-1.
            triggerClassName=""
            onSelect={(choice, label) => onDefaultsChange({
              startModel: choice,
              startModelLabel: choice.runtime === 'native' || choice.runtime === 'antigravity' ? label : undefined,
              // Keep the legacy `model` alias in step: session create and the status bar read it.
              ...(choice.runtime === 'claude' ? { model: choice.alias } : {}),
            })}
          />
          {defaultReason && (
            <FieldError as="p" className="leading-relaxed">
              {startSummary(defaults)} — {defaultReason.toLowerCase()}. New conversations start with no
              model chosen until this is fixed or you pick another one. Your choice is kept.
            </FieldError>
          )}
        </FieldRow>
        <ProjectFolderRow {...ctx} />
        <EveryChatInstructionsRow />
        {window.claude.native.supported === true && <SavedContextSettings />}
        <SessionNaming />
        <ReadAloudVoice />
        <VoiceVocabularyRow />
        {window.claude.native.supported === true && <StepGuardRow />}
        {window.claude.native.supported === true && <SpendPauseRow choice={shown ?? startChoice(defaults)} avail={avail} />}
        <SettingRow
          variant="item"
          title="Close-session prompt"
          description="Show tag options when closing a session"
          control={
            <Toggle
              checked={!closePromptDisabled}
              onChange={(show) => {
                const next = !show;
                setClosePromptDisabled(next);
                if (next) localStorage.setItem(CLOSE_PROMPT_SUPPRESS_KEY, '1');
                else localStorage.removeItem(CLOSE_PROMPT_SUPPRESS_KEY);
                shareSetting('youcoded-close-prompt-disabled');
              }}
              aria-label="Close-session prompt"
            />
          }
        />
        <SettingRow
          variant="item"
          title="Show recommended models"
          description="Suggest models at the bottom of the model picker"
          control={
            <Toggle
              checked={!recommendedDisabled}
              onChange={(show) => {
                const next = !show;
                setRecommendedDisabled(next);
                if (next) localStorage.setItem(RECOMMENDED_MODELS_HIDDEN_KEY, '1');
                else localStorage.removeItem(RECOMMENDED_MODELS_HIDDEN_KEY);
              }}
              aria-label="Show recommended models"
            />
          }
        />
      </section>

      {/* Only with the native runtime. */}
      {window.claude?.native?.supported === true && <SearchProvidersBlock />}
    </div>
  );
}

export const PAGES: PageDef[] = [
  {
    id: 'general',
    label: 'General',
    icon: <Icon><line x1="4" y1="7" x2="20" y2="7" /><circle cx="8" cy="7" r="2.2" fill="var(--panel)" /><line x1="4" y1="17" x2="20" y2="17" /><circle cx="16" cy="17" r="2.2" fill="var(--panel)" /></Icon>,
    render: (ctx) => <GeneralPage {...ctx} />,
  },
  {
    id: 'cloud',
    label: 'Cloud providers',
    needsNative: true,
    icon: <Icon><path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 8.5a3.5 3.5 0 0 1-.5 7H7z" /></Icon>,
    render: (ctx) => (
      // data-guide-anchor: the first-run tour rings the whole page.
      <div className="space-y-2" data-guide-anchor="providers">
        <ClaudeCodeBlock onOpenClaudePreferences={ctx.onOpenClaudePreferences} onCloseParent={ctx.onClosePanel} />
        <ChatGptBlock />
        <AntigravityBlock />
        <OpenRouterBlock />
        <CloudUsageSection />
      </div>
    ),
  },
  {
    id: 'local',
    label: 'Local models',
    needsNative: true,
    hiddenOnPhone: true,
    info: LOCAL_MODELS_INFO,
    icon: <Icon><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></Icon>,
    render: () => <LocalModelsBlock />,
  },
  {
    id: 'assistants',
    label: 'Your assistants',
    needsNative: true,
    icon: <Icon><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" /><path d="M18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15z" /></Icon>,
    render: () => <AssistantStylesSection />,
  },
  {
    id: 'permissions',
    label: 'Permissions',
    explainer: { intro: PERMISSIONS_EXPLAINER_INTRO, sections: PERMISSIONS_EXPLAINER_SECTIONS },
    icon: <Icon><path d="M12 3l7 3v5.5c0 4.3-2.9 8.1-7 9.5-4.1-1.4-7-5.2-7-9.5V6l7-3z" /><path d="M9 12l2 2 4-4" /></Icon>,
    // Claude Code's switch, then modes and Always-allow for other providers. PermissionsSection
    // has its own label, so no wrapper label.
    render: (ctx) => (
      <div className="space-y-4">
        <SkipPermissionsSection defaults={ctx.defaults} onDefaultsChange={ctx.onDefaultsChange} />
        <SessionMessagesSection />
        {/* The per-tool switches live with the assistants, and this is where people look for them. */}
        {window.claude.native.supported === true && featureWorks('own-assistants') && (
          <SettingRow
            variant="item"
            title="Turn tools off"
            description="Make an assistant with commands or the web switched off"
            onClick={() => ctx.goTo('assistants')}
          />
        )}
        <PermissionsSection />
      </div>
    ),
  },
  {
    id: 'specialists',
    label: 'Specialists',
    explainer: { intro: SPECIALISTS_EXPLAINER_INTRO, sections: SPECIALISTS_EXPLAINER_SECTIONS },
    icon: <Icon><circle cx="9" cy="8" r="3.2" /><path d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5" /><path d="M16 5.5a3 3 0 0 1 0 5.6" /><path d="M17.5 14.5c2 .6 3.5 2.4 3.5 4.5" /></Icon>,
    render: (ctx) => <div className="space-y-4"><SpecialistsSection cwd={ctx.cwd} /><LinkedAgentsSection /></div>,
  },
  {
    id: 'connections',
    label: 'Connections',
    needsNative: true,
    info: CONNECTIONS_INFO,
    icon: <Icon><path d="M9 3v5M15 3v5" /><path d="M6 8h12v3a6 6 0 0 1-12 0V8z" /><path d="M12 17v4" /></Icon>,
    render: () => <ConnectionsSection />,
  },
  {
    id: 'browser',
    label: 'Browser',
    needsBrowser: true,
    info: BROWSER_INFO,
    icon: <GlobeIcon className="w-4 h-4" />,
    render: () => <BrowserSettings />,
  },
];
