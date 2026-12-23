import type { SpecialistDefinitionView, DelegatedModelsView } from '../../../../shared/types';
import { BUILTIN_SPECIALIST_SUMMARIES } from '../../../../shared/specialist-summaries';

// The `specialists.list` roster. The built-ins mirror harness/specialists/builtins.ts (tools and the
// Settings line) so the consent block and the list are accurate; the rest are a personal, a project and a Claude Code `.claude/agents` file
// with narrowed grants.
export function specialistRoster(): SpecialistDefinitionView[] {
  return [
    {
      id: 'explorer', displayName: 'Explorer', source: 'builtin', grantScope: 'builtin', charter: 'read-only',
      description: BUILTIN_SPECIALIST_SUMMARIES.explorer,
      allowedTools: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'], warnings: [], offered: true,
    },
    {
      id: 'researcher', displayName: 'Researcher', source: 'builtin', grantScope: 'builtin', charter: 'read-only',
      description: BUILTIN_SPECIALIST_SUMMARIES.researcher,
      allowedTools: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'], warnings: [], offered: true,
    },
    {
      id: 'reviewer', displayName: 'Reviewer', source: 'builtin', grantScope: 'builtin', charter: 'read-only',
      description: BUILTIN_SPECIALIST_SUMMARIES.reviewer,
      allowedTools: ['Read', 'Glob', 'Grep'], warnings: [], offered: true,
    },
    {
      id: 'worker', displayName: 'Worker', source: 'builtin', grantScope: 'builtin', charter: 'read-write',
      description: BUILTIN_SPECIALIST_SUMMARIES.worker,
      allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'], warnings: [], offered: true,
    },
    {
      id: 'docs-writer', displayName: 'Docs Writer', source: 'personal', grantScope: 'user', charter: 'read-write',
      description: 'Writes and updates documentation in the project’s docs folder, matching the existing voice.',
      allowedTools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
      path: '/home/destin/.youcoded/specialists/docs-writer.md', warnings: [], offered: true,
      modelPreference: 'budget',
    },
    {
      // A project's `.claude/agents/` file is source 'claude-code' like a user-level one; only `path` differs.
      id: 'release-checker', displayName: 'Release Checker', source: 'claude-code', grantScope: 'project', charter: 'read-only',
      description: 'Walks the release checklist and reports anything not ready.',
      allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
      // A 'claude-code' source is always a `.claude/agents/` path, or definedBy() misreports it.
      path: '/home/destin/youcoded-dev/wecoded-themes/.claude/agents/release-checker.md',
      offered: true,
      warnings: [],
    },
    {
      id: 'code-reviewer', displayName: 'code-reviewer', source: 'claude-code', grantScope: 'user', charter: 'read-only',
      description: 'Expert code review specialist. Proactively reviews code for quality, security, and maintainability.',
      allowedTools: ['Read', 'Grep', 'Glob'],
      // User-level on purpose, so both definedBy() sentences show.
      path: '/home/destin/.claude/agents/code-reviewer.md',
      offered: true,
      warnings: [
        '2 tools this file asked for don’t exist here and were removed: NotebookEdit, MultiEdit.',
      ],
    },
  ];
}

export function delegatedModels(): DelegatedModelsView {
  return {
    budget: null,
    // Ids match fixtures/providers.ts's catalog so ModelPicker shows the label.
    frontier: { providerId: 'pv-openrouter', modelId: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  };
}
