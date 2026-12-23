// The "What the assistant was given" record an Antigravity chat publishes (main/agy/agy-context.ts),
// carried by wb-2 under `?agyChat=context`. Shaped by hand so every row kind is on screen.
import type { SessionContext } from '../../../../shared/types';

export const AGY_SESSION_CONTEXT: SessionContext = {
  assembledBy: 'antigravity',
  modelLabel: 'Gemini 4 Neon',
  contextWindowTokens: 1_048_576,
  systemPrompt: null,
  systemPromptSections: null,
  projectInstructions: { path: '/home/destin/projects/garden-planner/AGENTS.md', truncated: false, note: null },
  projectInstructionFiles: [
    { path: '/home/destin/projects/GEMINI.md', truncated: false },
    { path: '/home/destin/projects/garden-planner/GEMINI.md', truncated: false },
    { path: '/home/destin/projects/garden-planner/AGENTS.md', truncated: false },
  ],
  userInstructions: null,
  globalInstructionFiles: [
    { path: '/home/destin/.gemini/GEMINI.md', truncated: false },
    { path: '/home/destin/.gemini/config/plugins/wecoded-themes-plugin/rules/AGENTS.md', truncated: false, plugin: 'wecoded-themes-plugin' },
  ],
  skills: [
    { id: 'theme-builder', label: 'theme-builder', description: 'Build, preview and publish a community theme', scope: 'global' },
    { id: 'chatsearch', label: 'chatsearch', description: 'Search your past conversations', scope: 'global' },
    { id: 'plant-care', label: 'plant-care', description: 'Look up watering and light needs for a plant', scope: 'project' },
  ],
  skillsOffered: true,
  offeredCommands: [
    { name: 'goal', description: 'Run until the specified goal is completely finished.' },
    { name: 'plan', description: 'Plan carefully before executing a task.' },
    { name: 'agy-customizations', description: 'Comprehensive guide and reference for the Antigravity Customizations.' },
    { name: 'usage', description: 'Show session token usage and account quota' },
  ],
  tools: null,
  droppedMcpServers: [],
  toolServers: [
    { name: 'youcoded', source: 'youcoded', enabled: true },
    { name: 'youcoded-doc-comments', source: 'youcoded', enabled: true },
    { name: 'sqlite', source: 'settings', enabled: true },
  ],
  plugins: [
    { name: 'wecoded-themes-plugin', enabled: true, skills: ['theme-builder'], rules: ['AGENTS.md'], mcpServers: [], hooks: [] },
    { name: 'youcoded-reporter', enabled: true, skills: [], rules: [], mcpServers: [], hooks: ['youcoded-reporter'] },
  ],
  hookFiles: [
    { path: '/home/destin/projects/garden-planner/.agents/hooks.json', scope: 'project', hooks: [{ name: 'format-on-save', enabled: true, events: ['PostToolUse'] }] },
  ],
  engineFacts: { effort: 'High', mode: 'Default', plan: 'Google AI Pro', version: '1.6.1' },
};
