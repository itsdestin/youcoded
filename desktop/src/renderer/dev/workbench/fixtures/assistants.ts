// Practice data for Assistant settings → Your assistants and the new-chat picker.
import { ALL_TOOL_GROUPS, type AssistantView } from '../../../../shared/assistant-types';
import { ASSISTANT_PRESET, CODER_PRESET } from '../../../../shared/harness-manifest';

export function builtinAssistantViews(): AssistantView[] {
  return [ASSISTANT_PRESET, CODER_PRESET].map((p) => ({
    id: p.id, builtin: true, name: p.name, description: p.description ?? '', toolGroups: [...ALL_TOOL_GROUPS],
    permissionMode: p.id === 'coder' ? 'auto-edit' as const : 'ask' as const,
    instructions: 'You help with everyday work: answering questions, researching topics, and making things.',
  }));
}

export function seedAssistants(): AssistantView[] {
  return [
    {
      id: 'recipe-editor', builtin: false, name: 'Recipe editor', description: 'Tidies recipes into my card format.',
      instructions: 'Rewrite what I give you as a recipe card: title, ingredients, then short numbered steps.',
      toolGroups: ['read', 'change'], permissionMode: 'auto-edit',
    },
    {
      id: 'study-helper', builtin: false, name: 'Study helper', description: 'Explains things simply and quizzes me.',
      instructions: 'Explain in plain words, then ask me two questions to check I understood.',
      toolGroups: ['read', 'web'], permissionMode: 'ask',
    },
  ];
}
